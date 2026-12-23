# Goal time hold

This Host-only bundle adds the model-facing `hold_goal_until`,
`hold_goal_update`, and `hold_goal_cancel` tools for a timed hold during an
active goal.

The tool:

- requires a direct-human turn or the exact current goal round;
- requires the current goal to be `active`;
- blocks the current goal with the durable `time-hold` blocker reason;
- creates a one-shot Host scheduled task at the deadline, targeting the same
  Session; and
- lets the plugin resume the goal automatically when the scheduled task fires
  or the deadline arrives while the Session is live.

The scheduled task is intentionally user-visible: its title and instruction
record why the goal is being held, and the Automation tasks page shows the
next run. The goal appears `blocked` with the `time-hold` reason while the
hold is active. A scheduled-event turn cannot create the hold.

While the hold is active, the session is not frozen. Human messages, background
job completions, subagent settlements, and scheduled messages can still wake
it. The agent handles those turns while the goal remains blocked. A plain
human message does not end the hold; the next goal round therefore waits for
the same hold. If the situation changes, the agent can use:

- `hold_goal_update` to change the deadline and/or reason (valid only while a
  time hold is active); or
- `hold_goal_cancel` to remove the hold and resume the goal immediately (valid
  only while a time hold is active).

Both update and cancel are allowed from any model turn in the held session,
including a turn opened by a job, subagent, scheduled event, or human message.
`hold_goal_until` remains restricted to a direct-human turn or the exact
current goal round and requires an active goal.

The plugin keeps the scheduled task after it ends as a delivery record. It
removes only future active time-hold tasks when a goal is manually resumed,
paused, blocked for another reason, cleared, or replaced.

Limitations:

- the hold is represented by the existing blocked phase, not a first-class
  `waiting` goal phase;
- the scheduled task's prompt is delivered as a scheduled message when the
  hold ends;
- automatic resume relies on the Host schedule task or a live Session's
  plugin timer, so the plugin must be enabled when the deadline arrives.
- background jobs and subagents are not paused or awaited by the hold; their
  completion notices can wake the session, and after the hold resumes the goal
  driver will wait only for progressing subagent work, not for background jobs.
