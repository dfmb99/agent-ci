# Security model

AgentCI's local release is for one trusted tenant. Keep the API, database and object store on loopback and execute on disposable Linux worker VMs. Repository writers, image maintainers, host administrators and the worker registration credential are trusted. Use an operator-supplied policy outside the submitted repository. Import changes into each authorized Git mirror through an operator-controlled process.

User and worker bearer tokens are separate. A registered worker also receives a unique credential, and each attempt has a separate lease token. Workloads receive neither token, source credentials nor object-store credentials. Git snapshots come from already-present mirrors. API and retention clients can use an S3 endpoint with an operator-provided scoped access key and session token. The included storage credentials are for the isolated loopback development project.

Containers run with an immutable image, numeric non-root UID, no capabilities, no-new-privileges, read-only root, bounded tmpfs, CPU/memory/PID caps, a wall deadline and Docker's configured seccomp profile. AppArmor depends on the worker host. Default jobs have no network. Use a disposable worker VM and treat Docker and its kernel as part of the trust boundary. Job re-execution is possible after loss of a lease, so workflows should be safe to repeat and avoid deployment or irreversible effects.

Downloads are private, bounded and SHA-256 verified. Artifact archives permit regular files and directories. Archive links and traversal are rejected. Workload logs and failure details may contain hostile instructions. Treat them as data. Exact known token strings are redacted. Keep other sensitive values out of the source tree, job output, archives and caches.

For a suspected vulnerability, use a private channel with the person operating your checkout. Include the revision, environment and a minimal safe reproduction.
