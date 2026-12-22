# ADR-014 — Workspace and Durable Storage

- **Date:** 2026-12-16
- **Status:** SELECTED DIRECTION — IMPLEMENTATION PENDING
- **Parent baseline:** D-03 through D-08 (FROZEN)

## Decision
Separate storage into three distinct authorities:
1. **Build workspace:** Local Btrfs scratch filesystem with per-attempt-generation subvolume and qgroup hard quota (Host Agent owned).
2. **Host Agent journal:** Local root-owned SQLite WAL (`FULL` synchronous durability) — never inside Worker Pod writable layer or ephemeral container filesystem.
3. **Sandbox rootfs:** Managed by Containerd, never replacing Btrfs qgroup accounting.

If forced node interruption destroys the local journal or leaves state uncertain, Backend keeps the attempt `UNRESOLVED`, does not blindly release reservations, and requires termination evidence before reconciliation or retry under a new generation.
