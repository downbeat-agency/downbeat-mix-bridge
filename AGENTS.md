# Agents — Downbeat Mix Bridge

How agents work in this repo. Read this before changing anything. See README.md for what the repo does.

## Verify before you trust
For every bot, every repo, every fix.
1. Reproduce first. Show the problem happening before you change anything.
2. Failing test first. Write a test that fails because of the bug, then make it pass. Never weaken a test to get green.
3. Root cause as file and line. Form more than one hypothesis and rule them out with evidence, then name the exact file:line, not a theory.
4. Evidence, not explanation. Show before-and-after screenshots, video, logs or measurements from the real thing. UI changes need before-and-after screenshots or video. Performance claims need measurements on a real device. Say when you're relaying another bot.
5. Red means stop. A failing or flaky check stops the work until it's understood and fixed. Don't explain it away. A known flake gets one logged rerun at most.
6. Repeats become skills. When the same failure happens twice, write or update a skill so no bot repeats it.
Check impact beyond the diff: callers, shared code, data and other repos that depend on what you changed.
Keep changes as small as possible.

Source: Lauren (@poteto), "Loops You Can Trust" (https://x.com/poteto/status/2069824386283319343). Same text as the fleet kernel (dcos-kernel); change both together.

Repo note: the failing test is a `test/*.test.js` run with `npm test`; console behaviour is shown against the real console or Mixing Station, not only `--driver fake`.
