# Agents are no longer labeled stuck while their CLI is loading

Codex shows the pasted instructions and queues Enter until it has finished loading, which can take most of a minute on a busy machine. A launch now waits up to 90 seconds while the instructions are visibly unsent in the prompt box. It used to give up after 20 seconds and label the agent stuck. A launch also waits for the first screen of the CLI before it pastes, and the Claude profiles recognize the current Claude Code screen.
