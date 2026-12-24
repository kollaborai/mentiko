# Agents start working as soon as the CLI accepts input

Codex draws its prompt box several seconds before it acts on Enter, and much later on a busy machine. A launch now keeps submitting the instructions while they are visibly unsent in the prompt box, for up to 90 seconds. It used to stop after four quick tries, so agents were labeled stuck and sat idle until the monitor rescued them. A launch also waits for the first screen of the CLI before it pastes, and the Claude profiles recognize the current Claude Code screen.
