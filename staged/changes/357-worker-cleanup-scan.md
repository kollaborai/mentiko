# The background worker no longer restarts in a loop

The worker checked every recorded run with git every 30 seconds, which froze it long enough to be restarted on instances with many runs. It now uses git only for runs that have cleanup work waiting.
