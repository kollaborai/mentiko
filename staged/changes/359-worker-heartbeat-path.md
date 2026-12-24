# A healthy background worker is no longer restarted every three minutes

The process manager looked for the worker heartbeat in the wrong folder and restarted a healthy worker every 180 seconds. It now tells the worker which file to write.
