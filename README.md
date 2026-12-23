# Goal time hold

This Host-only bundle adds the model-facing `hold_goal_until` tool for a
timed sleep during an active goal.

The tool:

- requires a direct-human turn or the exact current goal round;
- blocks the current goal with the durable `time-hold` blocker reason;
- creates a one-shot Host scheduled task at the deadline, targeting the same
  Session; and
- lets the plugin resume the goal automatically when the scheduled task fires
  or the deadline arrives while the Session is live.

The scheduled task is intentionally user-visible: its title and instruction
record why the goal is being held, and the Automation tasks page shows the
next run. The goal appears `blocked` with the `time-hold` reason while the
hold is active. A scheduled-event turn cannot create or resume the hold.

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
