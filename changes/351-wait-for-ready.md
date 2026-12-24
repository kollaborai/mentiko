# Agents start working as soon as the CLI accepts input

Codex draws its prompt box several seconds before it acts on Enter. A launch now keeps submitting the instructions until the CLI accepts them. It used to give up after four quick tries, so agents were labeled stuck and sat idle until the monitor rescued them. A launch also waits for the CLI's first screen before it pastes, and the Claude profiles recognize the current Claude Code screen.
