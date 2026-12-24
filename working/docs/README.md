# Mentiko Documentation

Technical reference for the Mentiko platform - event-driven AI agent orchestration system.

## Quick Start

- [Getting Started](/getting-started) - 4-step tutorial (workspace → chain → run → schedule)
- [API Reference](/api) - REST endpoints and authentication
- [Your First Chain](/guides/your-first-chain) - Build your first agent pipeline

## Concepts

- [Event-Driven Architecture](/concepts/event-driven-architecture) - How Mentiko differs from DAG orchestration
- [Agent Chains](/concepts/agent-chains) - Common chain patterns and composition
- [Workspaces](/concepts/workspaces) - Local, SSH, and Docker execution modes
- [Secrets Management](/concepts/secrets-management) - Secure credential storage

## Guides

- [Your First Chain](/guides/your-first-chain) - Build and run your first chain
- [Testing Chains](/guides/testing) - Debugging and testing strategies
- [Production](/guides/production) - Monitoring and operating in production
- [Self-Hosting](/guides/self-hosting) - Deployment and infrastructure

## Reference

- [Events](/reference/events) - Event system reference
- [Schedules](/reference/schedules) - Cron scheduling and retries
- [Marketplace](/reference/marketplace) - Agent submission and templates
- [MCP Integration](/reference/mcp-integration) - Local MCP server setup

Audit activity can be summarized with `mentiko audit summary [since]`. When `since` is supplied, the summary includes entries from that date onward; invalid dates are rejected.

## Architecture

- [Hybrid Orchestration](/architecture/why-bash) - Where the TypeScript/shell boundary falls, and why
- [PTY Sessions](/architecture/pty-sessions) - Real terminal sessions for agents
- [Without Kubernetes](/architecture/without-kubernetes) - Lightweight deployment
- [File Events](/architecture/file-events) - File-based event system

## System Documentation

- [Roadmap](./ROADMAP.md) - product priorities and graph execution initiative
- [Architecture](/architecture.md) - Complete system architecture
- [API Reference](/API_REFERENCE.md) - Full API documentation
- [Design System](/DESIGN_SYSTEM.md) - UI/UX guidelines
- [Config Profiles](/CONFIG_PROFILES_SPEC.md) - Profile configuration
- [Decisions API](/DECISIONS_API.md) - Decision flow API
- [Auth Coverage](/AUTH_COVERAGE.md) - Authentication routes

## Operational Documentation

For deployment procedures, infra topology, monitoring, and troubleshooting, see the main project [CLAUDE.md](/CLAUDE.md) file.

---

**Status:** Wiki structure migration in progress. Content being organized and updated.
