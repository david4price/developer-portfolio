# Load Testing (P7-02)

_Run 2026-11-21 on the reference deployment (single K3s node, shared with other home-server
workloads) and on a throwaway local stack. Scripts: [`infrastructure/load-tests/`](../../infrastructure/load-tests/)._

**Result:** the API is far from its limits at any realistic traffic. In the cluster, 200 read
requests a second had p95 latency of 2.8 ms (under 6 ms at every rate) and no errors; the node
peaked at 6% CPU then, and at 9% during the local chat stage. The
measured numbers set the API's resources (below); `maxReplicas` stays at 3. One design gap
showed up under chat overload (see [Chat overload](#chat-overload-p7-08)).

## Method

Three stages, each with stop rules (node CPU over 60%, any other workload unhealthy, errors over
1%, p95 over 2 s) that never triggered. Usage came from `kubectl top` every 15 s, the API's own
[metrics](../deployment/kubernetes.md#api-metrics-p7-01), and `docker stats` for the local stack.

1. **Read path in the cluster.** A k6 pod in a temporary `loadtest` namespace, capped at 1 CPU,
   with a temporary NetworkPolicy letting only it reach the API port ([`cluster.yaml`](../../infrastructure/load-tests/cluster.yaml)).
   [`read-path.js`](../../infrastructure/load-tests/read-path.js) mixes the project list, a
   project page, the explorer snapshot, and readiness at a fixed rate, 60 s per step.
2. **Through Cloudflare.** The same script at 10 requests a second against the public API
   hostname from the home server, to see the tunnel and `cloudflared`.
3. **Chat, locally.** The released API image with chat and the classifier on, production's chat
   concurrency (1 AI call, 4 queued, 10 s wait), and a stand-in model that answers after 3 s
   ([`compose.chat.yaml`](../../infrastructure/load-tests/compose.chat.yaml),
   [`stub-ai.mjs`](../../infrastructure/load-tests/stub-ai.mjs)). Chat can't be load-tested in
   production: sessions need a real Turnstile solve, and the model runs on a shared GPU.
   Sessions are seeded into Redis with [`seed-sessions.sh`](../../infrastructure/load-tests/seed-sessions.sh)
   (Cloudflare's test secret returns no action, which the API rightly rejects).
   [`chat.js`](../../infrastructure/load-tests/chat.js) runs N visitors who send their next
   message as soon as the last one is answered. `MESSAGES=prose` sends a 941–944-character
   English question (about 184 tokens, one classifier window); `MESSAGES=dense` sends 999
   characters of rare letters (about 2,550 tokens, five full 512-token windows), the classifier's
   heaviest input. Token counts are from the classifier's own tokenizer.

To rerun stage 3 (from the repository root; `<env>` sets `POSTGRES_*` and free ports, as in
`.env.example`):

```bash
export API_IMAGE=ghcr.io/<owner>/portfolio-api@sha256:<released digest>
export TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA   # Cloudflare's test secret
stack=(docker compose -p chat-load --env-file <env> -f compose.full.yaml \
  -f infrastructure/load-tests/compose.chat.yaml)
"${stack[@]}" up -d --no-build --wait api stub-ai
sessions="$(mktemp)"   # holds valid session IDs: keep it out of the repository
infrastructure/load-tests/seed-sessions.sh 8 "${stack[@]}" > "$sessions"
k6 run -e BASE_URL=http://127.0.0.1:<API_PORT> -e VUS=4 -e MESSAGES=dense -e SESSIONS="$(cat "$sessions")" \
  infrastructure/load-tests/chat.js
"${stack[@]}" down -v
```

To rerun stage 1:

```bash
kubectl apply -f infrastructure/load-tests/cluster.yaml          # the Pod waits for the ConfigMap
kubectl -n loadtest create configmap k6-scripts --from-file=infrastructure/load-tests/read-path.js
kubectl -n loadtest wait --for=condition=Ready pod/k6
kubectl -n loadtest exec k6 -- k6 run -e BASE_URL=http://portfolio-api.portfolio.svc:3001 \
  -e RATE=50 -e DURATION=60s /scripts/read-path.js
kubectl delete -f infrastructure/load-tests/cluster.yaml         # also stops a run at once
```

## Results

### Stage 1: read path in the cluster

| Rate (req/s) | Errors | p50    | p95    | p99    | API pods (HPA) |
| ------------ | ------ | ------ | ------ | ------ | -------------- |
| 10           | 0      | 3.3 ms | 5.3 ms | 6.3 ms | 1              |
| 25           | 0      | 3.1 ms | 4.5 ms | 5.1 ms | 1 → 2          |
| 50           | 0      | 2.8 ms | 4.1 ms | 4.5 ms | 2              |
| 100          | 0      | 2.3 ms | 3.4 ms | 4.0 ms | 2 → 3          |
| 200          | 0      | 2.0 ms | 2.8 ms | 3.4 ms | 3              |

No step failed, so the API's capacity is above 200 requests a second; the API's own metrics
recorded only `2xx`. CPU cost is about 1.75m per request a second (about 350m in all at 200/s).
With the old 100m request the HPA scaled out at 25 requests a second, well before any pressure.
The autoscaler returned to one pod about 8 minutes after the load stopped.

### Stage 2: through Cloudflare

600 of 600 requests succeeded at 10 a second; p95 182 ms, nearly all of it the round trip to the
edge. `cloudflared` peaked at 35m CPU and 27 MiB.

### Stage 3: chat (local, stand-in model)

| Visitors | Messages | Result                                                     | p95    | API CPU peak | Memory peak |
| -------- | -------- | ---------------------------------------------------------- | ------ | ------------ | ----------- |
| 1        | 20       | all answered                                               | 3.04 s | 6%           | 580 MiB     |
| 2        | 21       | all answered, queued behind one AI slot                    | 6.07 s | 4%           | 581 MiB     |
| 4        | 23       | all answered, queue waits up to ~9 s                       | 12.1 s | 5%           | 379 MiB     |
| 8        | 6,465    | 23 answered; the rest `ai_overloaded`, at once (p95 37 ms) | —      | 100% (1 CPU) | 422 MiB     |

The same with `prose` messages (944 characters, one window), under the new 1Gi limit:

| Visitors | Messages | Result                                                       | p95     | API CPU peak | Memory peak |
| -------- | -------- | ------------------------------------------------------------ | ------- | ------------ | ----------- |
| 1        | 20       | all answered                                                 | 3.10 s  | 10%          | 571 MiB     |
| 2        | 21       | all answered, queued behind one AI slot                      | 6.18 s  | 10%          | 454 MiB     |
| 4        | 23       | all answered, queue waits up to ~9 s                         | 12.36 s | 10%          | 392 MiB     |
| 8        | 588      | 21 answered; the rest `ai_overloaded` (p50 330 ms: screened) | —       | 100% (1 CPU) | 426 MiB     |

And with `dense` messages (five full windows), also under 1Gi:

| Visitors | Messages | Result                                                                | p95     | API CPU peak | Memory peak |
| -------- | -------- | --------------------------------------------------------------------- | ------- | ------------ | ----------- |
| 1        | 18       | rejected by the classifier, or passed on after its 2 s timeout        | 5.57 s  | 100% (1 CPU) | 452 MiB     |
| 2        | 19       | as above, queued behind one classifier                                | 8.55 s  | 80%          | 452 MiB     |
| 4        | 22       | as above                                                              | 15.95 s | 100% (1 CPU) | 405 MiB     |
| 8        | 54       | 19 rejected by the classifier in all four runs; the rest timed out it | 18.19 s | 82%          | 408 MiB     |

Throughput is set by the one AI slot, as designed: about one reply per model call. Overflow is
turned away without hanging (`ai_capacity_rejections_total`: 6,436 immediate and 6 after waiting
with short messages; 559 and 8 with prose), and the container was never OOM-killed: under
1280Mi for the first run, under the new 1Gi limit for the prose and dense ones. Memory doesn't
grow with message size: scoring five windows peaked lower (452 MiB) than the first short run
(580 MiB), which includes loading the model.

**Dense messages and the classifier's timeout.** Scoring a dense message takes about 1.5–2 s of
one CPU (a single one was rejected after 1.55 s), close to the 2 s `CHAT_GUARD_TIMEOUT_MS`. Past
the timeout the rules' verdict stood alone (the design before P7-08), so most dense messages here went on to
the (stand-in) model unscored: 19 of 113 were rejected. Under load, any queued message can time
out the same way. The rules and the reply check still apply. Part of **P7-08**.

### Peak use per component

| Component   | Peak CPU | Peak memory | Request before → after        | Limit before → after |
| ----------- | -------- | ----------- | ----------------------------- | -------------------- |
| API         | 195m     | 590 MiB     | 100m, 896Mi → **250m, 640Mi** | 1280Mi → **1Gi**     |
| PostgreSQL  | 76m      | 43 MiB      | 50m, 128Mi (kept)             | 512Mi (kept)         |
| Redis       | 43m      | 10 MiB      | 25m, 32Mi (kept)              | 128Mi (kept)         |
| cloudflared | 35m      | 27 MiB      | 20m, 32Mi (kept)              | 128Mi (kept)         |
| Worker      | 1m       | 45 MiB      | 25m, 96Mi (kept)              | 192Mi (kept)         |

## Decisions

- **API CPU request 250m** (was 100m): at the HPA's 70% target a pod now scales out at about
  175m. From the measured cost (about 15m idle plus 1.5–2.2m per read request a second) that is
  roughly 70–100 read requests a second per pod, instead of 25. Pods still scale before latency
  moves.
- **API memory 640Mi request, 1Gi limit** (was 896Mi / 1280Mi): measured peak 590 MiB with the
  classifier loaded; prose and dense (five-window) messages stayed under it; the limit leaves about 1.7× that for GC and bursts.
- **`maxReplicas` stays 3:** three pods carried 200 requests a second with the node at 6%, and three
  640Mi requests fit easily beside the node's other workloads. More replicas add memory, not
  capacity anyone needs.
- **No CPU limits**, as before: the node has spare CPU, and throttling would only add latency.
- The other components stayed well inside their requests and limits, so they are unchanged.
- Not measured, so unchanged and still estimates: the `rules`-only API profile (`api.resources`,
  what forks run by default), the migration Job, and the backup CronJob.

## Chat Overload (P7-08)

With 8 visitors who retry at once, the API answered about 107 rejected messages a second and
used a full CPU doing it. Each message is screened (rules and the CPU classifier) before the AI
slot is checked (about 100 ms of CPU for a prose message: 60 CPU-seconds over 588 messages; the
330 ms p50 includes waiting for the classifier), and an immediate rejection is refunded against
the visitor's quotas, so a client
hammering an overloaded chat pays nothing for the screening it causes. Only Turnstile (needed per
session) and the one-message-at-a-time session lock bound it today. The rest of the API kept
answering, but a determined client could hold one pod's CPU, and while it does, other visitors'
messages queue for the classifier and can pass its timeout unscored (see dense messages above).
Tracked as **P7-08**.

**After P7-08** ([ADR 0003](../architecture/adr-0003-chat-screening-under-load.md)), on the same
stack built from the change:

| Run                  | Requests | Result                                                         | p50    | API CPU peak |
| -------------------- | -------- | -------------------------------------------------------------- | ------ | ------------ |
| 8 visitors, short    | 124,871  | 23 answered; the rest refused before screening (`precheck`)    | 1.3 ms | 96%          |
| 1 visitor, dense     | 24       | all scored and rejected within the 5 s budget; 0 reached model | 2.64 s | 100% (1 CPU) |
| 8 visitors, dense    | 65       | scored and rejected, or refused as busy; 0 reached the model   | 8.29 s | 80%          |
| 8 clients, `/health` | 402,050  | for comparison: the same no-pause flood on a trivial endpoint  | 0.5 ms | 129%         |

A rejected message now costs about 0.5 ms of CPU, against 10–100 ms before, and nothing
unscored reaches the model. A client that resends without pause still keeps a CPU busy, but so it
would on any endpoint: that limit belongs at the edge (Cloudflare, before the tunnel), **P7-09**.

## With monitoring (P9-07)

Stage 1 again on 2026-12-04, with Phase 9's monitoring stack live and its resource use sampled
every 15 s (`kubectl top`). Same script, steps, and stop rules; none triggered.

| Rate (req/s) | Requests | Errors | p50    | p95    | p99    | API pods (HPA) |
| ------------ | -------- | ------ | ------ | ------ | ------ | -------------- |
| 10           | 600      | 0      | 3.0 ms | 4.8 ms | 8.9 ms | 1              |
| 25           | 1,500    | 0      | 3.0 ms | 4.3 ms | 5.0 ms | 1              |
| 50           | 3,000    | 0      | 2.6 ms | 3.7 ms | 4.0 ms | 1              |
| 100          | 6,001    | 0      | 2.0 ms | 2.7 ms | 3.0 ms | 1              |
| 200          | 12,001   | 0      | 1.4 ms | 2.1 ms | 2.3 ms | 1 → 2          |

With P7-02's 250m request, the API scaled out only as the 200-a-second step ended (a second pod
at 12:30:46 UTC), and back to one pod about 6 minutes later. The node peaked at 13% CPU.

| Component          | Peak CPU | Peak memory |
| ------------------ | -------- | ----------- |
| API                | 339m     | 415 MiB     |
| Grafana            | 41m      | 293 MiB     |
| Loki               | 20m      | 137 MiB     |
| Prometheus         | 14m      | 114 MiB     |
| Alloy              | 51m      | 101 MiB     |
| kube-state-metrics | 3m       | 18 MiB      |
| PostgreSQL         | 63m      | 38 MiB      |
| Redis              | 35m      | 11 MiB      |
| cloudflared        | 7m       | 19 MiB      |

Alloy moved most (6m to 51m CPU) because it ships every extra log line. No alert rule changed
state during the run.
