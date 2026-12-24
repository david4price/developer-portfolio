# Observability: Logs, Metrics, and Alerts (Phase 9)

**Status: Proposed.** The plan for [ADR 0004](adr-0004-observability-stack.md). Each section
becomes **Confirmed** when the Phase 9 task that builds it is done
([roadmap](../implementation-roadmap.md#phase-9-observability-89)).

**Confirmed:**

- **Before Phase 9:** JSON logs with request ids (P2-04), the API's Prometheus metrics (P7-01),
  and the K3s API audit log on the host (P7-06). The audit log stays root-only on the host and is
  not shipped to Loki.
- **In the cluster:** every Application in `infrastructure/argocd/monitoring/` is applied.
  - **Logs (P9-03):** Loki and Alloy collect them, and a day of them passed the privacy check.
  - **Metrics (P9-04):** Prometheus and kube-state-metrics, with the API's metrics opened to
    Prometheus alone.
  - **Grafana (P9-05):** on the tailnet with its dashboards.
  - **Alerts (P9-06):** provisioned, drilled, and quiet for a week; they page the owner.
  - **Capacity (P9-07):** sized from 24 days of readings; stopping Prometheus or Loki leaves
    the site, API, and chat working.
- **In CI (P9-08):** the local Compose stack (`compose.observability.yaml`), never started on
  the reference host.

**Proposed:** the runbooks and final documentation (P9-09).

## Shape

```text
                          ┌──────────────── namespace: monitoring ─────────────────┐
 portfolio pods ──logs──▶ │ Alloy ──push──▶ Loki ◀──query──┐                       │
  (via the K8s API)       │                                 ├── Grafana ◀── tailnet │
 API pod :9464 ──scrape─▶ │ Prometheus ◀──scrape── KSM      │   (dashboards,        │
                          │      ▲─────────────query────────┘    alerts) ──▶ owner  │
                          └────────────────────────────────────────────────────────┘
```

- **Namespace:** `monitoring`, default-deny NetworkPolicies like `portfolio`.
- **Argo CD:** a new `monitoring` AppProject. Its sources are this repository and the upstream
  chart repositories, listed one by one. Its only destination is the `monitoring` namespace,
  and its only cluster-scoped kinds are ClusterRole and ClusterRoleBinding, for the kubelet
  metrics reader (P9-07). There is one Application per upstream chart, plus one
  for this repository's own manifests (NetworkPolicies and Roles; since P9-05 Grafana's
  dashboards and admin SealedSecret; since P9-06 the alert rules and the contact point).

## Layout

In Git since P9-02, applied by hand from P9-03 (🔒), like the other Argo CD files:

| Path                                                            | Holds                                                                                                                                                                                                                           |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infrastructure/argocd/monitoring-project.yaml`                 | The `monitoring` AppProject.                                                                                                                                                                                                    |
| `infrastructure/argocd/monitoring/<name>.yaml`                  | One Application per release: chart, exact version, and the archive's sha256 (annotation).                                                                                                                                       |
| `infrastructure/environments/production/monitoring/<name>.yaml` | Each release's values, image digests included (multi-source `$values` from `main`).                                                                                                                                             |
| `infrastructure/helm/monitoring/`                               | This repository's chart: default-deny and per-pod NetworkPolicies, the collectors' Roles in `monitoring`, and Grafana's dashboards (`dashboards/*.json`, as the `grafana-dashboards` ConfigMap; alert rules join in `alerts/`). |
| `infrastructure/environments/production/monitoring/secrets/`    | The namespace's SealedSecrets (Grafana's admin password), synced by the `monitoring` Application.                                                                                                                               |
| `infrastructure/monitoring/check-monitoring.sh`                 | The CI check, run by `pnpm helm:check`.                                                                                                                                                                                         |

**Pinned (Confirmed, 2026-11-25).** These are the newest stable releases that were at least a week
old, in the spirit of pnpm's minimum release age:

| Release            | Chart repository                             | Chart version | App version             |
| ------------------ | -------------------------------------------- | ------------- | ----------------------- |
| loki               | `grafana-community.github.io/helm-charts`    | 21.4.1        | Loki 3.7.10             |
| alloy              | `grafana.github.io/helm-charts`              | 1.16.0        | Alloy v1.22.0           |
| prometheus         | `prometheus-community.github.io/helm-charts` | 29.47.2       | Prometheus v3.16.0      |
| kube-state-metrics | `prometheus-community.github.io/helm-charts` | 9.0.1         | kube-state-metrics 2.20 |
| grafana            | `grafana-community.github.io/helm-charts`    | 14.5.0        | Grafana 13.3.1          |

Loki's and Grafana's charts now live in `grafana-community`. The `grafana` repository's
Grafana chart is deprecated, and its Loki chart serves Grafana Enterprise Logs. Every image
is pinned by its multi-arch index digest. Grafana uses its `-distroless` image.

**What the check enforces** (`pnpm helm:check`, CI's Helm job):

- **Applications:** each stays in the project, with every source listed there, one destination,
  an exact chart version, and values from this directory.
- **Charts:** each chart archive's sha256 matches the one recorded on its Application. Argo CD
  itself doesn't verify it, so CI catches a republished version.
- **Every render:**
  - passes kubeconform (this repository's chart also passes `helm lint --strict`);
  - uses only the kinds the project allows (so no Ingress or Secret, and no ClusterRole except
    the kubelet metrics reader);
  - stays in the namespace, with no NodePort or LoadBalancer;
  - has no host namespaces, host paths, or privileged containers;
  - pins every image by digest and gives every container resource requests.
- **This repository's chart:** it refuses to render without the API server range. Grafana gets
  no pod ingress (the node, which K3s always admits, needs none), and internet only as HTTPS
  egress for alerts (`alertEgress`). It is on in production since P9-06; off by default and in
  `ci/default-values.yaml`; and on in `ci/grafana-access-values.yaml`, so CI renders and checks
  that rule.
- **Selectors:** the pod labels, ports, and ServiceAccounts the policies and Roles name in
  `infrastructure/helm/monitoring/values.yaml` must match what the upstream charts (and the
  portfolio chart's API pods) actually render. A chart upgrade that renames one fails CI, so a
  policy can't silently match nothing.

A render that fails or comes out empty is a failure, never a pass. A failing step is counted and
the check carries on, so one run reports every problem. Each guardrail was checked by breaking it
on purpose.

## Logs

**Confirmed (P9-03, 2026-11-27):** live, validated, and a day of collected logs passed the privacy
check ([roadmap](../implementation-roadmap.md#phase-9-observability-89)).

- **Collection:** one Alloy Deployment (not a DaemonSet) with `discovery.kubernetes` and
  `loki.source.kubernetes`. It reads logs through the API server, so it needs no root, no
  privileged container, and no host paths. On one node, the extra load on the API server and
  kubelet is negligible (about 8,000 lines a day).
- **Scope:** pods in `portfolio` and `monitoring`. `kube-system` and `argocd` are left out for
  now.
- **Labels (low cardinality):** `namespace`, `app` (component), `container`, `pod`. JSON fields
  such as `level`, `context`, and `message.requestId` are parsed at query time with `| json`,
  never turned into labels.
- **Storage:** Loki in monolithic (single binary) mode with filesystem storage (TSDB, schema
  v13), on a `local-path` volume from a `volumeClaimTemplate`, so no Argo CD prune can delete it. **Retention: 30 days**,
  matching the audit log, enforced by the compactor; the volume is 5 GiB against about 55 MB
  of raw logs a month. `local-path` doesn't enforce sizes, so retention is the real limit.
- **Privacy:** the logging rules already forbid request bodies, chat messages, tokens, cookies,
  and personal data. P9-03's check of a day of collected logs (2026-11-27) found no site
  visitors' IPs, tokens, cookies, or chat text. The one client address was the operator's own
  tailnet device in Grafana's request log, which the owner signed off on as operator access. Loki is reachable only from Alloy, Grafana, Prometheus
  (which reads Loki's own metrics), and other Loki pods (itself, through its Services).
- **Outages lose logs (P9-07, 2026-12-04):** Alloy keeps no copy on disk. While Loki is down it
  retries each batch for a few minutes, then drops it ("final error sending batch, no retries
  left, dropping data"). A 20-minute stop left no lines for its first 12 minutes and only some
  for the rest. Accepted: logs here are for debugging, not records, and Monitoring broken pages
  within 15 minutes. Alloy's write-ahead log would close the gap, but it's experimental and needs
  its own volume.

## Metrics

**Confirmed (P9-04, 2026-11-26):** live and validated
([roadmap](../implementation-roadmap.md#phase-9-observability-89)).

- **Scrape path:** the chart gains `api.metrics.scrape.enabled`. When it is on, the API sets
  `API_METRICS_HOST` to `0.0.0.0` (no code change, since the setting is already a host string),
  and a NetworkPolicy allows ingress on 9464 only from pods labelled as Prometheus in the
  `monitoring` namespace. Every pod interface rather than the pod IP alone, because
  `kubectl port-forward` connects to the pod's loopback. The port stays out of the Service, the
  tunnel, and cloudflared's policy. When it is off, it stays on loopback as in P7-01.
  `check-chart.sh` accepts exactly these two renders. It fails any other host, the host network,
  any Service or container port, and any wider rule, including a rule that admits every port of
  the API pods. Refusal cases cover each of these.
- **Discovery:** Prometheus uses Kubernetes pod discovery in `portfolio`, keeping only API pods
  on the metrics port. Each replica is scraped on its own, so the HPA's 1–3 pods add up
  correctly with `sum()`.
- **kube-state-metrics:** limited to `portfolio` and `monitoring`. It covers restarts,
  `OOMKilled`, failed Jobs (the nightly backup), and Deployment replicas.
- **Container usage (P9-07, Proposed):** Prometheus scrapes the kubelet's `/metrics/resource` for
  per-container memory working set and CPU, kept only for `portfolio` and `monitoring`.
  - **Access:** it verifies the kubelet's certificate, signed by the cluster CA and valid for
    the node IP, and authenticates with its own token. That token needs one ClusterRole:
    `list`/`watch` on nodes and `get` on `nodes/metrics`.
  - **What the grant allows:** `nodes/metrics` lets the token read every kubelet metrics
    endpoint (`/metrics`, `/metrics/resource`, `/metrics/cadvisor`, `/metrics/probes`), for
    every namespace on the node. Only the scrape config narrows what Prometheus stores. It is
    still metrics only: `nodes/proxy`, which would also allow `exec` and logs, stays
    off-limits.
  - **No volume stats:** the kubelet's per-PVC stats report the node's whole filesystem for
    `local-path` volumes, so they aren't scraped. Volume sizes are measured on the host with
    `sudo sh -c 'du -sh /var/lib/rancher/k3s/storage/*'` (root expands the glob).
- **Storage:** Prometheus server only (no Alertmanager, Pushgateway, or node-exporter), with
  `--storage.tsdb.retention.time=30d` and `retention.size=4GB` on a 5 GiB volume. That's
  roughly 300 series at a 30 s interval.
- **Config reloads:** the chart's config reloader sidecar runs beside Prometheus and calls its
  reload endpoint over localhost when the ConfigMap changes. The chart doesn't restart the pod
  on config changes, so without the sidecar a synced scrape config would never apply.

## Least privilege

- **One ClusterRole (P9-07, Proposed):** `monitoring-kubelet-metrics-reader`,
  bound to Prometheus alone: `list`/`watch` on nodes and `get` on `nodes/metrics`.
  - **Reach:** every kubelet metrics endpoint, cAdvisor included, for every namespace. It reads
    metrics, never `exec` or logs.
  - **Guards:** the `monitoring` AppProject allows exactly ClusterRole and ClusterRoleBinding
    cluster-wide. `pnpm helm:check` fails any other cluster-wide RBAC from any chart, and an
    `aggregationRule` or `aggregate-to-*` labels on this one. It can't rule out another
    ClusterRole's aggregation selecting this one's labels; none in this cluster does today.
  - **Egress:** Prometheus may reach port 10250 on any host in `apiServerEgress.cidr` (the
    host's private range), not only the node, because the node's own address can't be committed
    to this public repository. RBAC covers only this cluster's kubelet; another host listening
    on 10250 in that range is reachable without it.
- **Namespace Roles everywhere else.** The portfolio chart gains `monitoring.readers` (off by
  default, P9-03 and P9-04). It renders a log reader Role in `portfolio` (`get`/`list`/`watch` on pods, `get` on
  `pods/log`) for Alloy, pod discovery (`list`/`watch` on pods) for Prometheus, and a state
  reader (`list`/`watch` on the kinds it reports) for kube-state-metrics. The upstream charts
  render no RBAC, so the `portfolio` AppProject still owns everything in its namespace.
- **In `monitoring` (Confirmed in Git, P9-02):** the monitoring chart grants Alloy the log reader
  and kube-state-metrics the state reader there. Prometheus needs no Role in `monitoring`: it
  scrapes Loki, Alloy, and kube-state-metrics through their Services.
- **Charts' own RBAC turned off:** Loki's chart, by default, gives Loki a ClusterRole that reads
  every ConfigMap and Secret in the cluster, for a rules sidecar this stack doesn't use. Its values
  turn both off. The Alloy, Prometheus, kube-state-metrics, and Grafana charts have
  `rbac.create: false`.
- **Unchanged:** the API's Infrastructure Explorer account still can't read logs
  (P6-01's `can-i` checks).
- **Audit log:** the P7-06 policy drops `get` on `pods/log` as routine reads, so Alloy adds
  nothing to it.
- **Containers:** non-root, read-only root filesystem, `cap_drop: [ALL]`, no service account
  token where none is needed (Loki, Grafana), and resource requests and memory limits on every
  container. Alloy runs as `nobody` with an `emptyDir` for its positions file. Grafana's
  root `chown` init container is off.
- **NetworkPolicies in `monitoring`:**

  | Pod                | Ingress from                      | Egress to                                                             |
  | ------------------ | --------------------------------- | --------------------------------------------------------------------- |
  | Alloy              | Prometheus (12345, its metrics)   | API server (6443), Loki (3100), DNS                                   |
  | Loki               | Alloy, Grafana, Prometheus; Loki  | Loki (3100, gRPC 9095, memberlist 7946), DNS                          |
  | Prometheus         | Grafana                           | API pods (9464), kube-state-metrics, Loki, Alloy, API server, DNS     |
  | kube-state-metrics | Prometheus                        | API server (6443), DNS                                                |
  | Grafana            | no pod (the node's tailnet proxy) | Loki, Prometheus, DNS, HTTPS 443 outside private ranges (alerts only) |

  Even as a single replica, Loki calls itself through its own Services: the compactor over gRPC
  (`common.compactor_grpc_address`) and the memberlist ring. So Loki pods may reach each other on
  3100, 9095, and 7946. **Confirmed (measured 2026-11-26):** K3s's policy controller always admits traffic from the node
  itself, which is also how kubelet probes reach pods behind a default deny: the host reached
  Loki's ClusterIP and pod IP although Loki's policy has no rule for it. `tailscale serve` runs on
  the node, so Grafana needs no ingress rule and `networkPolicy.grafana.ingressCidrs` stays
  empty. The node, and anything in its network namespace (host processes, hostNetwork pods),
  is trusted; other pods still need a rule.

## Grafana

**Confirmed (P9-05, 2026-11-27):** access, the admin password, storage, data sources, and
dashboards are validated on the tailnet; following a 5xx to its log lines is proven in CI
([roadmap](../implementation-roadmap.md#phase-9-observability-89)). Alert rules: see
[Alerts](#alerts).

- **Access:** a ClusterIP Service only, published on the tailnet with `tailscale serve` on HTTPS
  port 8444, the same way as Argo CD on 8443. There is no Ingress, tunnel, or public hostname.
  Anonymous access, sign-up, public dashboards, and external snapshots are off.
- **Admin password:** it comes from the `grafana-admin` SealedSecret, generated and sealed
  without ever being printed. The owner reads it with
  `kubectl -n monitoring get secret grafana-admin -o jsonpath='{.data.admin-password}' | base64 -d`.
- **Storage:** a 1 GiB volume for alert state and sessions. Grafana runs as a single Deployment
  with the `Recreate` strategy (SQLite on a ReadWriteOnce volume), and the claim carries
  `Prune=false` and Helm's `keep`, so Argo CD never deletes it.
- **No phoning home:** usage reporting, update checks, and plugin update checks are off, and no
  plugins are installed at runtime (`plugins.preinstall_disabled`). Grafana otherwise downloads a
  few app plugins from grafana.com at startup; on its first start in the cluster the
  NetworkPolicy blocked each with an error line. Since P9-06 opened HTTPS egress for alerts, only
  this setting stops them.
  - **Trade-off:** those apps include the Logs and Metrics Drilldown views, so logs and metrics
    are browsed with queries (Explore, and the provisioned dashboards) rather than point and
    click. Adding one later is a deliberate change: choose the install route for the pinned
    Grafana version (preinstall is off as a whole here) and pin its version in Git.
- **As code:** everything is provisioned from Git with UI edits disabled; a change made in the UI
  is exported and committed.
  - **Data sources** (in Grafana's values): Prometheus and Loki by Service name, not editable.
  - **Dashboards:** `infrastructure/helm/monitoring/dashboards/*.json`, in a "Portfolio" folder;
    saves are refused.
  - **Alert rules:** `infrastructure/helm/monitoring/alerts/*.json`, in a "Portfolio alerts"
    folder ([Alerts](#alerts)).
- **Dashboards** (the local stack mounts the same files):
  - **Portfolio health (Proposed until live):** one screen of green, orange, and red tiles: API
    and dependencies up, 5xx share and p95 over the hour (visitor requests), visitor requests,
    time since the last backup (or "last run failed"), restarts, the container closest to its
    memory limit, pods not ready for 5 minutes, monitoring targets down, and logs flowing. Below
    them, the last 24 hours of traffic and memory, and the firing alerts.
  - **Portfolio traffic (Proposed until live):** visitor requests to the API (health probes
    excluded) over 7 days. It has the 24-hour volume with its 4xx and 5xx shares and abandoned
    requests, requests per hour by route and by status, p95 by route, errors by code, and a
    routes table with requests, errors, and p95. Page views of the static site happen at
    Cloudflare and aren't here.
  - **Portfolio API:** requests, the 5xx share, p95 overall and by route, errors by code, client
    disconnects, readiness per dependency, and the server errors' log lines.
  - **Chat and AI:** usage first (sessions started, messages answered and refused, AI answer
    time, chat requests by route and status, and why messages were refused, by error code).
    Then inference time and outcomes, the wait queue and its p95, capacity rejections, and
    screening refusals.
  - **Workloads:** restarts, OOM kills, available against desired replicas, the HPA, time since
    the last successful backup, failed Jobs, Prometheus's storage, memory and CPU against limits
    and requests, and a 7-day table of each container's peak memory and CPU next to its
    requests and limits (the basis for sizing them in P9-07).
  - **Logs:** errors and warnings by app, and log lines filtered by namespace, app, request id,
    and a regex.
- **From a 5xx to its log lines:** the Loki data source turns every `requestId` in a log line
  into a link to the Logs dashboard filtered to that request, over the last 7 days. The API dashboard's server-error
  panel lists those lines. CI forces a real 503 (Redis stopped) and finds it through that
  panel's own query.

## Alerts

**Confirmed** (P9-06, 2026-12-04): each rule fired and resolved once in a drill (2026-11-26), all
18 notifications reached the owner, and the thresholds sent nothing in the quiet week that
followed.

Grafana-managed rules in `infrastructure/helm/monitoring/alerts/portfolio.json` (folder "Portfolio
alerts": eight rules in a group evaluated every minute, the Argo CD token rule hourly), provisioned with UI edits disabled. Each has a
severity, a summary, a link to its dashboard, and a runbook link (`docs/operations/runbooks.md`,
written in P9-09). Thresholds are starting points that P9-06 tunes against real traffic. Without
data, a rule stays OK, except API down and Monitoring broken, which treat silence as firing. When
a rule's query fails (its data source is down), it keeps its last state; only Monitoring broken
fires, so a Prometheus or Loki outage pages once rather than as a `DatasourceError` per rule.

| Alert                  | Source     | Condition (starting point)                                                                                                                                                                            |
| ---------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API down               | Prometheus | no API scrape target `up` for 5 min                                                                                                                                                                   |
| Dependency down        | Prometheus | `readiness_dependency_up == 0` for 3 min                                                                                                                                                              |
| Server errors          | Prometheus | 5xx above 5% of visitor requests (health probes excluded) over 10 min, with at least 20 requests                                                                                                      |
| Slow API               | Prometheus | p95 of visitor requests (health probes excluded) above 1 s for 15 min (P7-02 measured 2.8 ms at 200 rps)                                                                                              |
| Crash loop / OOM       | KSM        | waiting in `CrashLoopBackOff`, more than 3 restarts in 15 min, or a restart after an `OOMKilled`                                                                                                      |
| Backup failed          | KSM        | the latest backup Job failed (newer than the last success), or no successful run in 26 h                                                                                                              |
| Error logs             | Loki       | more than 5 `error`/`fatal` lines from one component in 10 min                                                                                                                                        |
| Argo CD token expiring | Loki       | the P6-05 reminder's warning or error line within the last 25 h (it logs once a day)                                                                                                                  |
| Monitoring broken      | Prometheus | Loki, Alloy, or kube-state-metrics down, Loki ingesting nothing for 15 min, or Prometheus storage above 4.5 GiB (90% of its volume; retention keeps it at 4 GiB); silence or a query error also fires |

- **Contact point:** the owner's chat bot. Its whole definition (type, destination, token) and
  the notification policy that routes every alert to it come from the `grafana-alerting-<n>`
  SealedSecret, so nothing about it is in Git. Policy: grouped by alert, repeated every 4 hours
  while firing, and resolved messages are sent. Forks get no contact point, and alerts show in
  Grafana only.
- **Loading:** Grafana mounts the rules ConfigMap and the contact point Secret in one read-only
  provisioning directory and reads it at startup, so both are named after their content:
  `grafana-alert-rules-<hash of the rule files>` and `grafana-alerting-<n>`, renamed on each
  re-seal. Grafana's values name both (`pnpm helm:check` checks them), so a change restarts
  Grafana.
  - **New rules ConfigMap:** a Grafana pod that syncs before it exists waits for it rather than
    loading stale rules. Old ConfigMaps aren't pruned, because a running pod may still mount one.
  - **Contact point Secret:** optional, so Grafana and every alert still start if it's missing or
    can't be unsealed (then without a contact point, until a restart). A fork drops the source.
- **Egress:** `networkPolicy.grafana.alertEgress` opens HTTPS (443) outside private ranges for
  Grafana alone.
- **Known gap:** if the node is down, nothing here can alert. An external uptime check is a
  separate decision.

## Local development

**Confirmed (P9-08)** by CI's `observability` job on every push. Rule 5 asks for every feature to run locally. The opt-in
`compose.observability.yaml` runs the cluster's Grafana, Loki, Prometheus, and Alloy images (same
digests, which `pnpm helm:check` enforces) beside `compose.full.yaml`
([how to use it](../deployment/local.md#local-observability-optional)):

- **Same names:** the data source uids (`prometheus`, `loki`), Prometheus job names, and log
  labels (`namespace`, `app`, `container`, `pod`) match the cluster's, so dashboards, alert rules,
  and queries work in both.
- **Prometheus** scrapes the API's metrics port on the Compose network; that port is published
  only on the host's loopback.
- **Alloy** reads this Compose project's container logs through `loki.source.docker`. Mounting the
  Docker socket is root-equivalent even read-only, so the file is opt-in, documented, and meant
  for contributors' own machines, never a shared host. Alloy runs as the image's root user for
  the socket, with no capabilities and a read-only root filesystem.
- **Exposure:** only Grafana is published, on `127.0.0.1`; its admin password is required
  (`GRAFANA_ADMIN_PASSWORD`).
- **Retention:** 7 days.
- **Files:** `pnpm check` validates the dashboards and alert rules (`scripts/check-monitoring-files.mjs`),
  so a broken JSON or rule fails CI for everyone.
- **CI:** the `observability` job starts both files and checks, through Grafana's data sources,
  that the API's metrics reach Prometheus and a request's log line reaches Loki.

## Capacity

**Confirmed (P9-07, 2026-12-24):** requests as set in P9-02, with Grafana's and Alloy's memory
raised from 24 days of readings (Grafana had run at 280–293 MiB against a 192Mi request):

| Pod                | CPU | Memory request | Memory limit |
| ------------------ | --- | -------------- | ------------ |
| Loki               | 50m | 256Mi          | 512Mi        |
| Prometheus         | 55m | 272Mi          | 544Mi        |
| Grafana            | 25m | 320Mi          | 512Mi        |
| Alloy              | 25m | 160Mi          | 256Mi        |
| kube-state-metrics | 10m | 64Mi           | 128Mi        |

Prometheus's figures include its config reloader (5m, 16Mi, limit 32Mi).

That's about 1.05 GiB requested and 1.9 GiB at most, on a node with roughly 24 GiB available.
Loki sets `GOMEMLIMIT` to 85% of its limit. Disk: two 5 GiB `local-path` volumes (Loki,
Prometheus) and 1 GiB for Grafana.

Peaks during P9-07's k6 run (2026-12-04, up to 200 API requests a second), all well inside the
limits: Grafana 41m and 293 MiB, Loki 20m and 137 MiB, Prometheus 14m and 114 MiB, Alloy 51m and
101 MiB, kube-state-metrics 3m and 18 MiB.
