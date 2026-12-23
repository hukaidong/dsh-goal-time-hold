/**
 * Goal time hold.
 *
 * A Host-only DSH plugin that lets an agent put its current goal into a
 * timed hold. The hold is durable in the goal's blocked reason and is made
 * visible as a one-shot Host scheduled task. The plugin owns the trusted
 * resume path: the model-facing goal tools deliberately reject a resume
 * from a scheduled-event turn.
 */

export const name = 'goal-time-hold'
export const inject = ['agents', 'goals', 'tools', 'schedule']

const HOLD_CODE = 'time-hold'
const MARKER_PREFIX = '[goal-time-hold:'
const HOLD_MESSAGE = /^Held until (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\. Reason: ([\s\S]*)$/
const MAX_TITLE_LENGTH = 120
const MAX_NODE_TIMER_MS = 2_147_483_647

const HOLD_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    goalId: { type: 'string' },
    revision: { type: 'integer' },
    phase: { type: 'string' },
    activation: { type: 'string' },
    until: { type: 'string' },
    reason: { type: 'string' },
    scheduleTaskId: { type: 'string' },
    scheduleTitle: { type: 'string' },
  },
  required: ['goalId', 'revision', 'phase', 'activation', 'until', 'reason', 'scheduleTaskId', 'scheduleTitle'],
}

const HOLD_PARAMETERS = {
  type: 'object',
  properties: {
    until: {
      type: 'string',
      description: 'Deadline as an ISO 8601 timestamp with an offset, for example 2026-12-23T19:05:00-08:00. Must be in the future.',
    },
    reason: {
      type: 'string',
      description: 'Short, concrete explanation of why the goal is waiting; shown in the scheduled task and the goal blocked reason.',
    },
  },
  required: ['until'],
  additionalProperties: false,
}

const HOLD_DESCRIPTION =
  'Put the current goal into a timed hold until a future ISO 8601 time. '
  + 'This marks the goal blocked with the durable "time-hold" reason, stops automatic goal rounds, '
  + 'and creates a visible one-shot Automation task at the deadline showing when and why the goal is held. '
  + 'The plugin automatically resumes the goal when the deadline arrives. '
  + 'Use this for real waits instead of burning goal rounds or relying on a scheduled turn to rearm the goal. '
  + 'Requires a direct-human turn or the exact current goal round; a scheduled turn is rejected.'

const HOLD_RENDER = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]

/** Render one thrown value. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Whether one message was produced by this plugin's scheduled wake task. */
function isHoldWake(message) {
  if (message?.source?.kind !== 'schedule') return false
  return message.content?.some(block =>
    block?.type === 'text' && typeof block.text === 'string' && block.text.startsWith(MARKER_PREFIX)) ?? false
}

/** Build the durable blocked-reason message. */
function holdMessage(untilIso, reason) {
  return `Held until ${untilIso}. Reason: ${reason}`
}

/** Read a durable time hold from a goal view. */
function parseHold(goal) {
  if (goal?.phase !== 'blocked' || goal.blockedReason?.code !== HOLD_CODE) return undefined
  const message = goal.blockedReason.message
  if (typeof message !== 'string') return undefined
  const match = HOLD_MESSAGE.exec(message)
  if (match === null) return undefined
  const until = Date.parse(match[1])
  if (!Number.isFinite(until)) return undefined
  return { until, untilIso: match[1], reason: match[2] }
}

/** Make a title within the Schedule title limit. */
function scheduleTitle(goal, reason) {
  const text = reason || goal.objective
  const prefix = 'Goal hold: '
  const limit = Math.max(0, MAX_TITLE_LENGTH - prefix.length)
  const characters = Array.from(text)
  const clipped = characters.length <= limit
    ? text
    : `${characters.slice(0, Math.max(0, limit - 1)).join('')}…`
  return `${prefix}${clipped}`
}

/** Build the human-readable scheduled task instruction, including the goal marker. */
function schedulePrompt(goal, untilIso, reason) {
  return `${MARKER_PREFIX}${goal.id}] Goal time hold wake-up. `
    + `Goal: "${goal.objective}". Held until ${untilIso}. Reason: ${reason}. `
    + 'The goal-time-hold plugin resumes the goal automatically when this task fires; '
    + 'this scheduled task is the visible timer for the hold.'
}

/** Whether a Schedule entry belongs to one Session's time-hold mechanism. */
function isHoldTask(task, sessionId, goalId) {
  if (task?.target?.kind !== 'session' || task.target.sessionId !== sessionId) return false
  if (typeof task.prompt !== 'string') return false
  return task.prompt.startsWith(goalId === undefined ? MARKER_PREFIX : `${MARKER_PREFIX}${goalId}]`)
}

/** Register the timed goal hold capability and its trusted resume listener. */
export function apply(ctx) {
  /** Per-session serialization for goal/schedule state reconciliation. */
  const queues = new Map()
  /** Per-session live deadline timers. */
  const timers = new Map()
  let disposed = false

  function warn(message, error) {
    if (error === undefined) {
      try { ctx.logger?.warn?.(`goal-time-hold: ${message}`) } catch {}
      return
    }
    try { ctx.logger?.warn?.(`goal-time-hold: ${message}: ${messageOf(error)}`) } catch {}
  }

  /** Serialize work for one exact Agent; stale work is skipped by reconcile. */
  function enqueue(agent, operation) {
    const sessionId = agent.session.id
    const previous = queues.get(sessionId) ?? Promise.resolve()
    const next = previous
      .catch(() => undefined)
      .then(() => disposed ? undefined : operation())
      .finally(() => {
        if (queues.get(sessionId) === next) queues.delete(sessionId)
      })
    queues.set(sessionId, next)
    return next
  }

  function cancelTimer(sessionId) {
    const entry = timers.get(sessionId)
    if (entry === undefined) return
    timers.delete(sessionId)
    if (entry.timer !== undefined) clearTimeout(entry.timer)
  }

  function armTimer(agent, goal, hold) {
    const sessionId = agent.session.id
    const current = timers.get(sessionId)
    if (current !== undefined
      && current.goalId === goal.id
      && current.revision === goal.revision
      && current.until === hold.until) return
    cancelTimer(sessionId)
    const entry = {
      goalId: goal.id,
      revision: goal.revision,
      until: hold.until,
      timer: undefined,
    }
    const delay = Math.max(0, Math.min(hold.until - Date.now(), MAX_NODE_TIMER_MS))
    entry.timer = setTimeout(() => {
      const latest = timers.get(sessionId)
      if (latest !== entry) return
      timers.delete(sessionId)
      if (Date.now() < entry.until) {
        armTimer(agent, goal, hold)
        return
      }
      void enqueue(agent, () => reconcile(agent)).catch(error => warn('timer reconcile failed', error))
    }, delay)
    timers.set(sessionId, entry)
  }

  async function listTasks() {
    const tasks = []
    let offset = 0
    for (;;) {
      const page = await ctx.schedule.list({ limit: 500, offset })
      tasks.push(...page.items)
      offset += page.items.length
      if (page.items.length === 0 || offset >= page.total) break
    }
    return tasks
  }

  async function deleteTask(agent, id) {
    try {
      await ctx.schedule.edit({ id, action: 'delete' }, agent.session.id)
    } catch (error) {
      warn(`could not delete schedule task ${String(id)}`, error)
    }
  }

  async function createTask(agent, goal, hold, signal) {
    return ctx.schedule.create({
      title: scheduleTitle(goal, hold.reason),
      prompt: schedulePrompt(goal, hold.untilIso, hold.reason),
      timing: { kind: 'at', at: hold.untilIso },
      target: { kind: 'session', sessionId: agent.session.id },
    }, agent.session.id, signal)
  }

  function tryResume(agent, goal, hold) {
    if (Date.now() < hold.until) return false
    try {
      ctx.goals.resume(agent, { id: goal.id, revision: goal.revision })
      return true
    } catch (error) {
      warn(`could not resume goal ${goal.id}`, error)
      return false
    }
  }

  /** Bring one live Agent's goal and schedule wake task back into agreement. */
  async function reconcile(agent) {
    if (ctx.agents.get(agent.id) !== agent) return
    const goal = ctx.goals.get(agent)
    const hold = parseHold(goal)
    if (hold !== undefined) {
      if (Date.now() >= hold.until) {
        cancelTimer(agent.session.id)
        tryResume(agent, goal, hold)
        return
      }
      armTimer(agent, goal, hold)
      const tasks = await listTasks()
      const matching = tasks.filter(task =>
        task.status === 'active' && isHoldTask(task, agent.session.id, goal.id))
      const good = matching.find(task => Math.abs(Date.parse(task.scheduledAt) - hold.until) < 1000)
      for (const task of matching) {
        if (task !== good) await deleteTask(agent, task.id)
      }
      if (good === undefined) await createTask(agent, goal, hold)
      return
    }
    cancelTimer(agent.session.id)
    const tasks = await listTasks()
    const future = Date.now() + 1000
    for (const task of tasks) {
      if (task.status === 'active'
        && isHoldTask(task, agent.session.id)
        && Date.parse(task.scheduledAt) > future) {
        await deleteTask(agent, task.id)
      }
    }
  }

  /** Resume a time-held goal when its scheduled wake message is enqueued. */
  async function resumeFromWake(agent) {
    const goal = ctx.goals.get(agent)
    const hold = parseHold(goal)
    if (hold === undefined) return
    if (Date.now() < hold.until) return
    tryResume(agent, goal, hold)
  }

  /** Direct-human or exact-current-goal-round authority, mirroring the goal tools. */
  function requireHoldAuthority(agent, goal) {
    if (ctx.agents.get(agent.id) !== agent) {
      throw new Error('goal-time-hold: the calling Agent is not the live registry instance')
    }
    const boundary = ctx.agents.turnBoundaryOf(agent.session)
    if (boundary.openTurnStartSeq === null) {
      throw new Error('goal-time-hold: a timed hold requires an open model turn')
    }
    const directHumanAllowed = agent.session.header.origin !== 'subagent'
    let directHuman = false
    let goalRound = false
    for (const event of agent.session.snapshotEvents(boundary.openTurnStartSeq)) {
      if (event.type !== 'user/message') continue
      const source = event.data.source
      if (source?.kind === 'user') {
        if (directHumanAllowed) directHuman = true
        continue
      }
      if (source?.kind === 'goal'
        && source.goalId === goal.id
        && source.revision === goal.revision
        && source.round === goal.roundsStarted) {
        goalRound = true
      }
    }
    if (!directHuman && !goalRound) {
      throw new Error('goal-time-hold: a timed hold requires a direct human turn or the exact current goal round')
    }
  }

  ctx.tools.register({
    name: 'hold_goal_until',
    host: 'independent',
    description: HOLD_DESCRIPTION,
    parameters: HOLD_PARAMETERS,
    output: { schema: HOLD_OUTPUT_SCHEMA, render: HOLD_RENDER },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('goal-time-hold: a timed hold requires a calling Agent')
      const untilMs = Date.parse(args.until)
      if (!Number.isFinite(untilMs)) {
        throw new Error('goal-time-hold: until must be an ISO 8601 timestamp with an offset')
      }
      if (untilMs <= Date.now() + 1000) {
        throw new Error('goal-time-hold: until must be more than one second in the future')
      }
      const untilIso = new Date(untilMs).toISOString()
      const reason = typeof args.reason === 'string' && args.reason.trim() !== ''
        ? args.reason.trim()
        : 'Waiting until the requested time.'

      return enqueue(agent, async () => {
        const goal = ctx.goals.get(agent)
        if (goal === undefined) throw new Error('goal-time-hold: no current goal to hold')
        requireHoldAuthority(agent, goal)
        if (goal.phase !== 'active') {
          throw new Error(`goal-time-hold: goal must be active, but phase is ${goal.phase}`)
        }
        const hold = { until: untilMs, untilIso, reason }
        const task = await createTask(agent, goal, hold, exec.signal)
        try {
          const current = ctx.goals.get(agent)
          if (current === undefined || current.id !== goal.id || current.revision !== goal.revision
            || current.phase !== 'active') {
            throw new Error('goal-time-hold: the goal changed while the wake task was being created')
          }
          const blocked = ctx.goals.block(agent, { id: goal.id, revision: goal.revision }, {
            code: HOLD_CODE,
            message: holdMessage(untilIso, reason),
          })
          return {
            goalId: blocked.id,
            revision: blocked.revision,
            phase: blocked.phase,
            activation: blocked.activation,
            until: untilIso,
            reason,
            scheduleTaskId: task.id,
            scheduleTitle: task.title,
          }
        } catch (error) {
          await deleteTask(agent, task.id)
          throw error
        }
      })
    },
  })

  ctx.on('goal/changed', ({ agent }) => {
    void enqueue(agent, () => reconcile(agent)).catch(error => warn('goal reconcile failed', error))
  })

  ctx.on('agent/created', ({ agent }) => {
    void enqueue(agent, () => reconcile(agent)).catch(error => warn('agent reconcile failed', error))
  })

  ctx.on('agent/disposed', ({ agent }) => {
    cancelTimer(agent.session.id)
  })

  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!isHoldWake(message)) return
    void enqueue(agent, () => resumeFromWake(agent)).catch(error => warn('wake reconcile failed', error))
  })

  ctx.effect(() => () => {
    disposed = true
    for (const entry of timers.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
    }
    timers.clear()
  }, 'goal-time-hold timers')

  for (const agent of ctx.agents.list()) {
    void enqueue(agent, () => reconcile(agent)).catch(error => warn('initial reconcile failed', error))
  }
}
