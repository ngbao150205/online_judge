# ADR-015 — Resource Accounting and cgroup v2

- **Date:** 2026-12-16
- **Status:** SELECTED DIRECTION — IMPLEMENTATION PENDING
- **Parent baseline:** D-09 (FROZEN)

## Decision
1. Use unified cgroup v2 with an independently identifiable cgroup per BuildAttempt sandbox under a dedicated Build runtime subtree.
2. Host Agent enforces and accounts for CPU quota/usage/throttling (`cpu.stat` `usage_usec`), memory, PID, I/O where supported, and Btrfs qgroup disk quota.
3. Keep Worker Pod metrics separate from Build sandbox metrics.
4. Fail closed when cgroup identity or resource accounting is ambiguous.
