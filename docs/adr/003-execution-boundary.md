# 003 Trusted Linux workers

Run trusted allowlisted revisions on disposable Linux worker hosts or VMs. The worker controls Docker and keeps credentials outside jobs. Jobs use a digest-pinned image with a read-only root, capped tmpfs, no network by default and a non-root identity. Docker host access belongs to operators. The trusted boundary includes image maintainers and repository writers.
