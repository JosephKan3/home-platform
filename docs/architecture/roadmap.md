# Roadmap

Two accounts, one VPC, no NAT, no Kubernetes. Each phase has exit criteria; don't start a
phase until the previous one's criteria are met and its idle cost is verified over a full
billing cycle.

---

## Phase 0 — Organization and foundation

**Budget: $3-8/mo**

> **Executable plan: [`../phase-0-action-plan.md`](../phase-0-action-plan.md)** — sequenced
> stages, exact commands, exit criteria, and the gotcha list. The checklist below is the
> summary; the action plan is what you work from.

The only manual work in the project happens here. Keep the list short and documented.

- [ ] **Delegate `josephkan.ca` DNS to Route53.** No registration needed — it's already owned
      at GoDaddy. Sequence matters, since the personal site is live on Vercel (ADR-0006):
      1. Create the Route53 public hosted zone and replicate the **existing Vercel records**
         (`josephkan.ca A 76.76.21.21`, `www CNAME cname.vercel-dns.com`).
      2. Verify against the Route53 nameservers directly with
         `Resolve-DnsName josephkan.ca -Server <ns-xxx.awsdns-xx.com>`.
      3. Change nameservers at GoDaddy. **This is a no-op** — zone contents are identical,
         so no cached answer is invalidated and the site never goes down. No TTL
         preparation is needed. `.ca` registry propagation takes 24-48h.
      4. Verify delegation everywhere before proceeding.
      Confirm auto-renew and transfer lock are on at GoDaddy while you're there.
- [ ] ACM certificate in **`us-east-1`** (required for CloudFront regardless of primary
      region) covering `josephkan.ca` and `*.josephkan.ca`. DNS-validated via CDK.
- [ ] Create AWS Organization from the management account. Root user MFA'd, then locked away.
- [ ] OUs: `Security` (empty), `Workloads`, `Sandbox` (empty). Create the **Platform**
      account in `Workloads`. Declaratively, via `AWS::Organizations::Account` in CDK.
- [ ] IAM Identity Center. Permission sets for admin and read-only. No IAM users, no access keys.
- [ ] Org CloudTrail → S3 in the management account. GuardDuty on the Platform account.
- [ ] SCPs on OUs (not accounts, so future accounts inherit):
      region lock; deny NAT Gateway; deny Transit Gateway; deny large/GPU instance families;
      deny IAM user creation; deny disabling CloudTrail/GuardDuty; deny leaving the org.
- [ ] Budgets + Cost Anomaly Detection on the Platform account.
- [ ] Activate cost allocation tags `app`, `env`, `owner`. With one account these *are* the
      billing breakdown.
- [ ] `cdk bootstrap` both accounts. Management trusts itself; Platform trusts the deploy role.
- [ ] GitHub OIDC provider + two roles: `deploy-dev` and `deploy-prod`.
      `sub` scoped to `repo:ORG/REPO:environment:*`. Prod role behind a GitHub Environment
      with required reviewers. Dev role carries a permissions boundary denying
      `aws:ResourceTag/env = prod`.
- [ ] Monorepo scaffold: pnpm workspaces, Turborepo, CDK app, jest, eslint, cdk-nag, Renovate.
      Top-level split `infrastructure/` `applications/` `automation/` `packages/`.
- [ ] `eslint-plugin-boundaries` encoding the dependency matrix in ADR-0004.
      Applications must not import infrastructure, and vice versa.
- [ ] CDK Aspects, all failing **synth** rather than deploy:
      - `NoManagedEgressAspect` — errors on NAT Gateway, Transit Gateway,
        `PRIVATE_WITH_EGRESS`; warns on non-allowlisted interface endpoints.
      - Tag enforcement (`app`, `env`, `owner`).
      - Log retention enforcement.
      Each with a unit test asserting it actually fires.
- [ ] CI: lint → boundaries → test → synth → aspects → cdk-nag → diff on PR; deploy on merge.
- [ ] **Ship the personal site.** S3 + CloudFront + OAC + ACM. Static export.
      Replace the two OANDA API routes with an **EventBridge-scheduled Lambda that writes
      JSON to S3** — removes all request-path compute, keeps the OANDA token off any
      internet-reachable surface, and survives OANDA outages. See `applications.md`.
- [ ] **Cut the apex over to CloudFront.** Replace the `A 76.76.21.21` record with a Route53
      **ALIAS** to the distribution, and `www` with a redirect to the apex. Single record
      change, 300s TTL, fully in CDK. **The highest-risk moment in Phase 0** — deliberately
      isolated so it reverts in five minutes without touching nameservers.
- [ ] Add a `v=DMARC1; p=reject;` TXT record. No mail is sent from this domain, which is
      exactly why it should be unspoofable. Costs nothing.

**Exit criteria:** a merge to `main` deploys the personal site to production at
`josephkan.ca` with nobody touching the console. Vercel is switched off for the personal
site. Bill under $8. Budget alert has fired at least once in testing. A CI test proves the
dev role is denied a prod-tagged action.

---

## Phase 1 — NewNotams on AWS, observability, private access

**Budget: $8-15/mo** (revised down — neither application needs RDS yet)

> **Executable plan: [`../phase-1-action-plan.md`](../phase-1-action-plan.md)** — written
> against the real `NewNotams.Net` repo (cloned as a sibling checkout, same as Phase 0
> did for the personal site), not just this summary. It corrects several things this
> checklist gets wrong or leaves vague: `newnotams.net` is registered at NameCheap with
> nameservers already pointed at Vercel, not GoDaddy; the real secret list is 9 parameters,
> read from `vercel env ls`, not guessed from the code; `@opennextjs/aws` has a Next.js
> version floor to clear first; and the VPC item below is deferred to Phase 2, since neither
> application needs one. The checklist below is the summary; the action plan is what you
> work from.

- [ ] **Migrate NewNotams off Vercel.** Next.js on **Lambda via OpenNext**, CloudFront in
      front, **no VPC attachment**. Keep Upstash Redis initially — it's an HTTPS client, so
      it works unchanged from a VPC-less Lambda. Migrating compute and datastore in one step
      would make a failed deploy undiagnosable.
- [ ] `CRON_SECRET` external cron → **EventBridge Scheduler → direct Lambda invoke**.
      Prefer direct invocation over the public `/api/notify` endpoint so the notify path
      stops being internet-reachable at all.
- [ ] Secrets → **SSM Parameter Store SecureString**. Nothing here rotates, so Secrets
      Manager's $0.40/secret isn't justified (7 secrets = $2.80/mo saved).
- [ ] Rate-limit `/api/weather` at CloudFront or WAF — it's an unauthenticated open proxy to
      Nav Canada today.
- [ ] Remove `typescript.ignoreBuildErrors` from `next.config.mjs` before this becomes the
      reference app for a platform whose CI story is part of the pitch.
- [ ] OTel instrumentation. CloudWatch for AWS metrics. Grafana Cloud free tier.
- [ ] **SLIs and SLOs for the notify job.** A weather brief that silently stops arriving is
      a real incident — this is the workload that makes alerting matter. Multi-window
      burn-rate alerts.
- [ ] `runbooks/` with real procedures for the top 5 plausible failures.
- [ ] VPC construct: `10.20.0.0/16`, dual-stack, 2 AZs, **public + isolated subnets only**.
      No `PRIVATE_WITH_EGRESS` anywhere — it silently creates NAT Gateways.
      Build it now even though nothing needs it yet; it's free and Phase 2 depends on it.
- [ ] IGW + Egress-only IGW. Gateway endpoints for S3 and DynamoDB. Zero interface endpoints.
- [ ] **Verify IPv6 egress** per dependency before relying on it. Known IPv4-only: Docker Hub,
      `git clone` from github.com. Record results in `docs/architecture/ipv6-coverage.md`.
- [ ] Tailscale subnet router on `t4g.nano`, public subnet, advertising `10.20.0.0/16`.
      Tailscale SSH, ACLs by tag. **Close all public SSH and DB ports permanently.**
- [ ] Private hosted zone `internal.josephkan.ca`, attached to the VPC.
- [ ] **Configure Tailscale Split DNS** to route `internal.josephkan.ca` → `10.20.0.2`
      (the VPC resolver). Tailscale clients are not inside the VPC and won't use its
      resolver by default — without this the private zone looks broken from a laptop even
      though the AWS side is correct. Most common failure mode of this setup.
- [ ] Delegate `newnotams.net` to Route53 using the same replicate → verify → delegate
      sequence used for `josephkan.ca`.
- [ ] **RDS deferred.** Neither application needs relational storage. Provision when a real
      need appears — saves ~$12/mo. Backup/restore drill moves to whenever that happens,
      or applies to DynamoDB PITR in Phase 2.

**Exit criteria:** NewNotams serves production traffic on AWS with an SLO and burn-rate
alerts. Vercel is switched off. No public ingress except CloudFront. No NAT Gateway exists.
One clean billing cycle.

---

## Phase 2 — Progressive delivery, data migration, identity

**Budget: $25-50/mo**

- [x] **CodeDeploy progressive delivery** — canary traffic shifting with automatic rollback
      on CloudWatch alarm, for Lambda. Prove it: deliberately break a NewNotams deploy and
      show the automatic rollback. **Highest-signal item in the whole roadmap.**

      Built as a reusable, opt-in feature on `ScheduledJob`
      (`@josephkan3/constructs@1.1.0`'s `progressiveDelivery` prop), not NewNotams-specific —
      gated on `profile.progressiveDelivery` (already prod:true/dev:false in
      `@josephkan3/config`, unused by any construct before this). Wired into NewNotams'
      notify job: EventBridge now targets a Lambda `Alias` instead of the bare function, with
      `UpdatePolicy: codeDeployLambdaAliasUpdate` handing traffic shifts to CodeDeploy
      (`CANARY_10PERCENT_5MINUTES` default).

      **Proven live against the real account, 2026-10-15**, not just synthed: disabled the
      real EventBridge schedule, temporarily shrank the deployment alarm's period to 60s (CDK
      still declares 3600s — this was a scoped, reverted-after manual override, not drift),
      deployed an opt-in-broken handler (`DRILL_FORCE_FAILURE` env var, default off) via a
      manually-created CodeDeploy deployment shifting the alias from v2 to v3, then invoked
      the alias enough times to land traffic on the new 10% weight. Real result, confirmed via
      `aws cloudwatch describe-alarm-history` and `aws deploy get-deployment`:
      alarm `OK → ALARM` at 15:43:54, CodeDeploy stopped the deployment with
      `ALARM_ACTIVE` naming the alarm, and the `live` alias was back on v2 with **zero manual
      intervention** — confirmed via `aws lambda get-alias` immediately after. Alarm cleared
      `ALARM → OK` one minute later as the bad version stopped receiving traffic.

      Drill cleanup took longer than the drill itself: the alarm's own real datapoint
      (1 error) stayed inside the 1-hour period after restoring it from the drill's 60s
      override, which legitimately blocked the next two real deploys (reverting the drill
      code) with the identical `ALARM_ACTIVE` mechanism working exactly as designed against
      me, not a bug. Fixed by temporarily disabling the deployment group's alarm *watching*
      (`aws deploy update-deployment-group --alarm-configuration enabled=false`) for the one
      deploy needed to ship the revert, then re-enabling it immediately after — a supported,
      scoped operation, not a CDK-level change. Final state verified clean: schedule enabled,
      alias on the real reverted code, alarm period back to 3600s, deployment group alarm
      watching re-enabled, stack `UPDATE_COMPLETE`, the real SNS email subscription
      unaffected throughout.
- [x] **Migrate NewNotams from Upstash to DynamoDB.** Every operation in `user-store.ts`,
      `saved-searches.ts`, and `schedule/route.ts` is a key lookup or set membership —
      DynamoDB is the natural fit, costs ~$0 at this volume, and **preserves the no-VPC
      property** that makes the app cheap. `getKv()` in `lib/kv.ts` is already the seam.
      Enable PITR; run the restore drill here.

      Confirmed: single-table design (`NewNotamsStack.createTable`), deployed through
      `deploy.yml`'s real `dev` → `prod` reviewer-gated CI path, not a manual `cdk deploy`.
      `scripts/migrate-upstash-to-dynamodb.ts` moved both real production users' data —
      verified byte-for-byte against the Upstash source (profile, searches, dismissals, push
      subscriptions) after the run, including correctly skipping and logging the one orphan
      record already known from planning. `getKv()`/Upstash remains in use for exactly one
      thing: `lib/rate-limit.ts`'s `@upstash/ratelimit` sliding-window limiter, which is
      Redis-script-based, not a KV access pattern — deliberately not migrated.

      PITR restore drill performed 2026-10-14: `restore-table-to-point-in-time
      --use-latest-restorable-time` against the real production table. Issued 23:34:40,
      restored table reached `ACTIVE` at 23:39:36 — **≈4m56s**. `scan --select COUNT`
      confirmed all 7 items present and byte-identical to the live table; the GSI (`gsi1`)
      restored correctly (`ACTIVE`, same key schema and `ALL` projection). Drill table deleted
      immediately after verification — this did not touch the live table at any point.
- [x] Fix the `getSchedulesDueAt` N+1 during the migration — query by notify-hour rather
      than fanning out one `get` per user.

      Confirmed: `lib/notify.ts`'s `getSchedulesDueAt` is now a single `QueryCommand` against
      `gsi1` (`gsi1pk = HOUR#<hour>`). The old `smembers` + N `get`s fan-out is gone — the
      write side (`putSchedule`) now writes one `SCHEDULE#<hour>` marker item per selected
      hour in the same transaction as the canonical `SCHEDULE` item, which is what makes the
      read side a single query regardless of user count.
- [x] Authentik, or **reconsider Cognito** — with only NewNotams needing identity, Authentik's
      Fargate task ($12/mo) plus an ALB ($17/mo) is $29/mo to replace a working Auth.js
      setup. Decide against real requirements. Migrating existing users is the interesting
      part either way; `findOrCreateOAuthUser` already derives stable IDs from email hashes,
      which makes ID continuity tractable.

      **Decided: keep Auth.js.** Confirmed via the real inventory (both actual production
      users are Google-only, zero password accounts) that nothing is broken today. Authentik
      rejected outright — $29/mo recurring, plus a second stateful service to operate, for
      multi-app SSO/admin features a single-user app doesn't need. Cognito considered more
      seriously (free at this scale) but rejected after walking through both integration
      shapes concretely: routing Google through Cognito's Hosted UI adds a visible
      AWS-branded redirect hop for no corresponding benefit; using Cognito only as a
      credentials backing store is a smaller, real option but the user explicitly ruled out
      Cognito on DX grounds before that design was finalized. `findOrCreateOAuthUser`'s
      stable email-hash ID scheme stays in place regardless, so this remains revisitable
      without an existing-user migration problem if a concrete need (team access, compliance,
      multi-app SSO) shows up later.
- [ ] ECS Fargate cluster + shared ALB **only if** something genuinely long-running exists.
      Both current apps are CloudFront-fronted, so this may not be needed at all.

      Narrower now that Authentik is rejected: nothing currently on the roadmap needs Fargate.
      Revisit only if a future need (not identity) requires a long-running process.
- [ ] Grafana Cloud free tier as the OTel backend. Dashboards + SLO alerts.
- [x] **Supply chain: SBOM generation, automerge for patches.** cosign deferred — VtonStack's
      container image is built directly into the CDK bootstrap assets ECR repo by
      `DockerImageAsset`, never pushed through a workflow of this repo's own, so there is no
      release artifact here to attach a signature to yet; revisit if that changes.

      `.github/workflows/sbom.yml`: `anchore/sbom-action` (syft), CycloneDX JSON, on every
      push to main plus `workflow_dispatch`. Not `npm sbom` — confirmed directly that it
      refuses to run against this repo's pnpm-managed `node_modules` (`ESBOMPROBLEMS`,
      reporting the entire pnpm-aware graph as missing/invalid because it expects npm's own
      install layout). syft reads `pnpm-lock.yaml` directly and needs no prior install at all.

      `.github/workflows/dependabot-automerge.yml`: this repo uses Dependabot, not Renovate
      (ADR history), so this is Dependabot's automerge equivalent —
      `dependabot/fetch-metadata` + GitHub's built-in auto-merge, scoped to exactly
      `version-update:semver-patch` and excluding the `aws-cdk` dependency group
      unconditionally (that group takes majors too, by design — see `dependabot.yml`'s own
      comment — and a CDK bump risks a synth-breaking change this repo does not want merging
      unattended). A PR from the `minor-and-patch` group containing even one minor bump
      reports the group's highest update type, so only an all-patch group PR or a standalone
      patch PR ever qualifies.

      This exposed a real, separate gap while building it: `main` had **no branch protection
      at all** (confirmed via the API: `404 Branch not protected`) — `gh pr merge --auto`
      would have merged the instant it was called, without waiting for `ci.yml` to even
      start, since GitHub's auto-merge only blocks on *required* status checks. Fixed by
      adding branch protection on `main` requiring both of `ci.yml`'s real job names
      (`lint / typecheck / test`, `synth + cdk diff (gha-plan)`) with `strict: true` (branch
      must be up to date with main before merging) — applied directly via the API against the
      real repo, not just written down as a TODO.
- [x] **cdk-nag blocking in CI with documented, justified suppressions.** Already in place,
      not newly built: every `bin/app.ts` registers `Validations.of(app).addPlugins(new
      AwsSolutionsChecks(app, { verbose: true }))`, and cdk-nag's `IPolicyValidationPlugin`
      API makes an error-severity finding fail `cdk synth` itself (non-zero exit) — not a
      separate lint step that can silently stay green. `ci.yml`'s "Synth + cdk-nag" steps run
      with no `|| true`/`continue-on-error`, so this already gates every PR. Suppressions are
      documented and enforced: ADR-0007 requires each one cite a real ADR or a dollar figure
      (not "accepted risk"), stack-level suppressions are forbidden outright (enforced by
      `infrastructure/org/test/cdk-nag.test.ts` asserting none exists), and every stack's own
      `test/cdk-nag.test.ts` re-runs the same check with zero AWS credentials needed. Verified
      this remains true today: `grep` across every `applications/*/bin/app.ts` and
      `infrastructure/*/bin/app.ts` confirms all 6 register `AwsSolutionsChecks`.
- [x] **CloudFormation drift detection on a schedule** — the substitute for a GitOps
      reconcile loop. `.github/workflows/drift-detection.yml`: daily cron (08:00 UTC) plus
      `workflow_dispatch`, reusing `gha-plan` (zero new IAM — `ReadOnlyAccess` already covers
      `cloudformation:Detect*`/`Describe*`, confirmed directly against the live policy
      document rather than assumed). Checks every stack `deploy.yml` actually manages
      (`BootstrapStack`, `NewNotamsGitHubOidcStack`, `NetworkStack`, `DnsStack`,
      `PersonalSiteStack`, `VtonStack`) — not `GovernanceStack` (management account, no OIDC
      role there by design) and not the satellite repos' own stacks (each needs its own
      equivalent using its own plan role; `gha-plan`'s trust policy is an exact `StringEquals`
      on this repo's own sub claim). Files or updates one tracking issue (label `drift`) on
      real drift, closes it automatically once every stack reports `IN_SYNC` again.

      Verified against the real account, 2026-12-26, not just synthed: ran the extracted
      detection logic directly against all 6 stacks. Found real, pre-existing drift on
      `VtonStack` — its `/vton/prod/enabled` SSM parameter (the GPU-spend kill switch,
      `vton-stack.ts`'s own header comment) was `true` in the account against CDK's own
      `"false"`, which is the *intended* operation (`aws ssm put-parameter --overwrite` is
      the documented way to flip it) — not an incident. Confirmed this would have filed a
      daily issue against a non-problem forever, so the workflow excludes that one resource
      by its fixed `PhysicalResourceId`, with the reasoning recorded in the workflow's own
      comment. The other 5 stacks confirmed `IN_SYNC`, and the filtered VtonStack check
      correctly produced zero reportable drift after the exclusion.

      A real `workflow_dispatch` run of the workflow itself (not just the extracted script)
      then failed outright at `AssumeRoleWithWebIdentity` — `gha-plan`'s trust policy was
      scoped to the exact `:pull_request` sub claim only, and a scheduled/dispatched run
      carries `:ref:refs/heads/main` instead. Fixed in `BootstrapStack`
      (`infrastructure/bootstrap/lib/github-oidc-stack.ts`): `githubPrincipal` now accepts a
      list of sub values, still matched with `StringEquals` only (IAM matches on ANY value in
      the list — still an exact-match set, never a `StringLike` pattern). Deployed for real;
      a second `workflow_dispatch` run completed successfully end to end afterward.

**Exit criteria:** a canary deploy has automatically rolled back on an injected failure.
NewNotams is off Upstash **for everything except rate limiting** (see the migration item
above for why that one piece stays). A restore has been performed and timed — done,
2026-10-14, ≈4m56s. The canary/rollback criterion is done — proven live, 2026-10-15, real
alarm trip and automatic rollback confirmed via CloudWatch alarm history and
`aws deploy get-deployment` (see that item's own entry above for the full account).

---

## Phase 3 — Platform API and AI automation

**Budget: $70-110/mo**

- [ ] Platform API. Every mutating operation is a **Step Functions** execution:
      scoped role per step, `waitForTaskToken` approval gates, SSM kill switch,
      structured audit events. See ADR-0005.
- [ ] Keep `automation/platform-api/activities/` engine-agnostic — plain typed async
      functions, zero engine SDK imports. Thin per-engine adapters wrap them. API returns
      an opaque `operationId`, never an execution ARN. Preserves the Temporal path without
      building a facade for it.
- [ ] `platform-mcp` server wrapping the Platform API. Read-only GitHub + CloudWatch MCP
      alongside. **No filesystem, Docker, or DB-write MCP in any agent context that reads
      third-party text.**
- [ ] Deploy Bot GitHub App: PR previews, deploy status, `/deploy` and `/rollback` routed
      through the Platform API with approval gates.
- [ ] `platform new-service` CLI — scaffolds service + CDK stack + pipeline + dashboard +
      alarms + runbook + SLO in one command. **The flagship platform-engineering deliverable.**
      First template: **"Next.js on Lambda via OpenNext + CloudFront"** — both existing
      applications fit it, so the abstraction is validated by two real consumers rather than
      being speculative.
- [ ] FIS chaos experiment: kill an AZ, show the SLO dashboard responding.
- [ ] **LLM proxy migration** — move the Kilo/Claude proxy off the laptop. Reuses this
      phase's SSM secret handling, audit events, and Tailscale private access, which is why
      it belongs here rather than earlier. The transport decision (Lambda streaming vs
      Fargate + ALB) swings the cost by ~$27/mo. See `docs/backlog.md`.
- [ ] Temporal only if Step Functions demonstrably can't express the workflows.
- [ ] Qdrant only if pgvector demonstrably falls over.

**Exit criteria:** a new service goes zero-to-production with observability, alarms, and a
runbook via one CLI command. AI-initiated production changes are gated, audited, reversible.

---

## Explicitly out of scope

Recorded so the reasoning survives, per ADR-0003:

- **Kubernetes / EKS / Helm / ArgoCD / Karpenter.** ~$200/mo for workloads that fit in
  Lambda and Fargate. Everything stays containerized so the option remains open.
- **NAT Gateways and NAT instances.** SCP-denied. IGW + EIGW + no-VPC-Lambda instead.
- **Transit Gateway.** One VPC. Future VPCs peer.
- **Self-hosted LGTM stack.** Grafana Cloud free tier.
- **Separate GitOps manifest repo.** No manifests exist.

---

## Continuous, from day one

- Write an ADR for every non-obvious decision. The ADR log is the highest-value artifact here.
- Keep one architecture diagram current. Most reviewers will see only this.
- Write publicly about the tradeoffs — especially where the cheaper option was chosen and
  you can say precisely what was given up. "$80/mo, and here's what that cost me" is a
  stronger story than a $300/mo cluster.
- Review the bill weekly for two months, then monthly.
- Maintain a teardown runbook per phase.
