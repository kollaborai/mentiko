# Agents get their instructions once the CLI is ready

A launch now waits for the agent CLI to draw its first screen before it pastes the instructions, for every profile that has a ready pattern. It used to paste about one second after starting the CLI, so agents were labeled stuck and sat idle until the monitor rescued them. The Claude profiles also recognize the current Claude Code screen.
