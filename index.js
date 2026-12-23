/**
 * Goal time hold.
 *
 * A Host-only DSH plugin that lets an agent put its current goal into a
 * timed hold. The hold is durable in the goal's blocked reason and is made
 * visible as a one-shot Host scheduled task. While held, the session stays
 * responsive to other sources (human messages, jobs, subagents, scheduled
 * events); the agent can react and can update or cancel its active hold.
 * The plugin owns the trusted resume path: the model-facing goal tools
 * deliberately reject a resume from a scheduled-event turn.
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
  + 'The goal must be active; an already held, paused, blocked, or complete goal cannot start a new hold. '
  + 'Requires a direct-human turn or the exact current goal round; a scheduled turn is rejected.'

const UPDATE_PARAMETERS = {
  type: 'object',
  properties: {
    until: {
      type: 'string',
      description: 'New deadline as an ISO 8601 timestamp with an offset. Omit to keep the current deadline.',
    },
    reason: {
      type: 'string',
      description: 'New short explanation of why the goal is waiting. Omit to keep the current reason.',
    },
  },
  additionalProperties: false,
}

const UPDATE_DESCRIPTION =
  'Update the current goal time hold. Valid only while the goal is blocked by this plugin\'s time-hold. '
  + 'At least one of until or reason is required. The deadline, reason, visible Automation task, and timer are all updated; '
  + 'the goal remains blocked. Any model turn in the held session may call this, including a turn opened by a human message, '
  + 'a background job completion, a subagent settlement, or a scheduled message, so the agent can react to a changed situation.'

const CANCEL_DESCRIPTION =
  'Cancel the current goal time hold and resume the goal immediately. '
  + 'Valid only while the goal is blocked by this plugin\'s time-hold. Removes future hold wake tasks and rearms the goal. '
  + 'Any model turn in the held session may call this, including a turn opened by a human message, a background job completion, '
  + 'a subagent settlement, or a scheduled message. A plain human message does not itself cancel the hold.'

const CANCEL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    goalId: { type: 'string' },
    revision: { type: 'integer' },
    phase: { type: 'string' },
    activation: { type: 'string' },
    previousUntil: { type: 'string' },
    previousReason: { type: 'string' },
    cancelledTaskIds: { type: 'array', items: { type: 'string' } },
  },
  required: ['goalId', 'revision', 'phase', 'activation', 'previousUntil', 'previousReason', 'cancelledTaskIds'],
}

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

  /** Find or repair the one visible Schedule task for a held goal. */
  async function ensureHoldTask(agent, goal, hold, signal) {
    const expectedTitle = scheduleTitle(goal, hold.reason)
    const expectedPrompt = schedulePrompt(goal, hold.untilIso, hold.reason)
    const tasks = await listTasks()
    const matching = tasks.filter(task =>
      task.status === 'active' && isHoldTask(task, agent.session.id, goal.id))
    const good = matching.find(task =>
      task.title === expectedTitle
      && task.prompt === expectedPrompt
      && Math.abs(Date.parse(task.scheduledAt) - hold.until) < 1000)
    if (good !== undefined) {
      for (const task of matching) {
        if (task.id !== good.id) await deleteTask(agent, task.id)
      }
      return good
    }
    if (matching.length > 0) {
      const existing = matching[0]
      try {
        const updated = await ctx.schedule.edit({
          id: existing.id,
          action: 'update',
          patch: {
            title: expectedTitle,
            prompt: expectedPrompt,
            timing: { kind: 'at', at: hold.untilIso },
          },
        }, agent.session.id, signal)
        if (updated !== undefined && updated !== null
          && typeof updated === 'object' && !('code' in updated)
          && 'id' in updated && updated.status === 'active') {
          for (const task of matching) {
            if (task.id !== existing.id) await deleteTask(agent, task.id)
          }
          return updated
        }
      } catch (error) {
        warn(`could not update schedule task ${existing.id}`, error)
      }
    }
    const created = await createTask(agent, goal, hold, signal)
    for (const task of matching) {
      if (task.id !== created.id) await deleteTask(agent, task.id)
    }
    return created
  }

  /** Remove every active time-hold wake task for one Session. */
  async function cancelHoldTasks(agent) {
    const tasks = await listTasks()
    const active = tasks.filter(task =>
      task.status === 'active' && isHoldTask(task, agent.session.id))
    for (const task of active) await deleteTask(agent, task.id)
    return active.map(task => task.id)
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
      await ensureHoldTask(agent, goal, hold)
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

  ctx.tools.register({
    name: 'hold_goal_update',
    host: 'independent',
    description: UPDATE_DESCRIPTION,
    parameters: UPDATE_PARAMETERS,
    output: { schema: HOLD_OUTPUT_SCHEMA, render: HOLD_RENDER },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('goal-time-hold: an update requires a calling Agent')
      if (args.until === undefined && args.reason === undefined) {
        throw new Error('goal-time-hold: hold update requires at least one of until or reason')
      }
      return enqueue(agent, async () => {
        if (ctx.agents.get(agent.id) !== agent) {
          throw new Error('goal-time-hold: the calling Agent is not the live registry instance')
        }
        const goal = ctx.goals.get(agent)
        const hold = parseHold(goal)
        if (goal === undefined || hold === undefined) {
          throw new Error('goal-time-hold: there is no active time hold to update')
        }
        let untilMs = hold.until
        let untilIso = hold.untilIso
        if (args.until !== undefined) {
          untilMs = Date.parse(args.until)
          if (!Number.isFinite(untilMs)) {
            throw new Error('goal-time-hold: until must be an ISO 8601 timestamp with an offset')
          }
          if (untilMs <= Date.now() + 1000) {
            throw new Error('goal-time-hold: until must be more than one second in the future')
          }
          untilIso = new Date(untilMs).toISOString()
        }
        let reason = hold.reason
        if (args.reason !== undefined) {
          const next = args.reason.trim()
          if (next === '') throw new Error('goal-time-hold: reason must not be empty')
          reason = next
        }
        if (untilMs <= Date.now() + 1000) {
          throw new Error('goal-time-hold: the hold deadline is already due; provide a future until')
        }
        const nextHold = { until: untilMs, untilIso, reason }
        cancelTimer(agent.session.id)
        ctx.goals.resume(agent, { id: goal.id, revision: goal.revision })
        const activeGoal = ctx.goals.get(agent)
        if (activeGoal === undefined || activeGoal.id !== goal.id || activeGoal.phase !== 'active') {
          throw new Error('goal-time-hold: the goal changed while updating the hold')
        }
        const blocked = ctx.goals.block(agent, { id: activeGoal.id, revision: activeGoal.revision }, {
          code: HOLD_CODE,
          message: holdMessage(untilIso, reason),
        })
        let task
        try {
          task = await ensureHoldTask(agent, blocked, nextHold, exec.signal)
        } catch (error) {
          throw new Error(`goal-time-hold: hold updated but the wake task could not be synced: ${messageOf(error)}`)
        }
        armTimer(agent, blocked, nextHold)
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
      })
    },
  })

  ctx.tools.register({
    name: 'hold_goal_cancel',
    host: 'independent',
    description: CANCEL_DESCRIPTION,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: CANCEL_OUTPUT_SCHEMA, render: HOLD_RENDER },
    async execute(_args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('goal-time-hold: a cancellation requires a calling Agent')
      return enqueue(agent, async () => {
        if (ctx.agents.get(agent.id) !== agent) {
          throw new Error('goal-time-hold: the calling Agent is not the live registry instance')
        }
        const goal = ctx.goals.get(agent)
        const hold = parseHold(goal)
        if (goal === undefined || hold === undefined) {
          throw new Error('goal-time-hold: there is no active time hold to cancel')
        }
        cancelTimer(agent.session.id)
        const resumed = ctx.goals.resume(agent, { id: goal.id, revision: goal.revision })
        const cancelledTaskIds = await cancelHoldTasks(agent)
        return {
          goalId: resumed.id,
          revision: resumed.revision,
          phase: resumed.phase,
          activation: resumed.activation,
          previousUntil: hold.untilIso,
          previousReason: hold.reason,
          cancelledTaskIds,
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
