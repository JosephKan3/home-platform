# VTON

The virtual try-on web app as one container Lambda, reachable only over Tailscale through the private gateway (`PrivateGatewayStack` in `pilot-receipts-platform`). The GPU runs on Modal, outside AWS. The app's source is in its own repository.

Address: `https://vton.josephkan.ca` (real, publicly-trusted HTTPS — see "Custom domain" below) or
`https://pilot-receipts-gate-1.tail766a6a.ts.net:8443` (the underlying Tailscale name, unchanged).

## First deploy

1. Set the Modal workspace budget. It is the only hard limit on GPU spend.
2. Deploy `PrivateGatewayStack`. `VtonStack` reads its role from SSM and fails without it.
3. Save a Modal token as two SecureStrings with the default key. The leading space keeps it out of shell history in most shells.

   ```
    aws ssm put-parameter --type SecureString --name /vton/prod/modal-token-id --value ...
    aws ssm put-parameter --type SecureString --name /vton/prod/modal-token-secret --value ...
   ```

4. Run the "Deploy VTON" workflow. It builds the image, starts it once as a check, then deploys.

   `deploy-vton.yml`'s `cdk deploy VtonStack` step passes no `--parameters` — on a first deploy
   this fails outright, since `GateServerRoleName`, `PlatformZoneId`, and `GateServerPrivateIp`
   (see "Custom domain" below) have no default. Deploy once by hand first, with:

   ```
   npx cdk deploy VtonStack \
     --parameters GateServerRoleName=<pilot-receipts-platform's real PilotReceiptsStack GateServerRole physical name> \
     --parameters PlatformZoneId=<public josephkan.ca hosted zone ID> \
     --parameters GateServerPrivateIp=<pilot-receipts-platform's PilotReceiptsStack GateServerPrivateIp output>
   ```

   CloudFormation then remembers those three values across every later update, including the
   ones `deploy-vton.yml`'s own unparameterized `cdk deploy` performs — confirmed directly:
   three automated `Deploy VTON` runs after the parameters were first supplied all left them
   unchanged (`aws cloudformation describe-stacks --query Stacks[0].Parameters`).

5. Open the address and upload one garment. This tests background removal, which runs on ARM64 and can't be proved before a real deploy.
6. Turn image requests on.

## Custom domain

`vton.josephkan.ca` gets real, publicly-trusted HTTPS the same way `pilot-receipts-platform`'s
`receipts.josephkan.ca` and `pilot-quiz-platform`'s `pilot-quiz.josephkan.ca` do:
`VtonStack.addCaddyVhost` writes its own `/etc/caddy/sites-enabled/vton.caddy` vhost on the
shared gate server (installed by `pilot-receipts-platform`'s own `CaddyStack`), with its own
DNS-01 IAM grant scoped to the `_acme-challenge.vton.josephkan.ca` TXT record only, and its own
apex A record in the private hosted zone `infrastructure/dns`'s `DnsStack` created for it
(`vtonZoneVpcId` context flag).

The vhost's `reverse_proxy` target is `localhost:18443` — not a new listener. That is the exact
local port `PrivateGatewayStack`'s own proxy already listens on for the existing
`tailscale serve --https=8443` path; it already reads the real function URL from SSM at request
time and signs each request with the gate server's role. The domain is a second front door onto
that identical already-signing listener, not a second signer.

Reaching it from a browser also needs a Tailscale Split DNS entry (`10.20.0.2`, restricted to
`vton.josephkan.ca`) at `https://login.tailscale.com/admin/dns` — a one-time manual step, same
as the other two apps' own entries.

```
curl https://vton.josephkan.ca/        # once Split DNS is set up
```

## Kill switch

Image requests run only while `/vton/prod/enabled` is `true`. It starts as `false`. The app checks it before every request; a request already running finishes.

```
aws ssm put-parameter --overwrite --name /vton/prod/enabled --value false
```

A deploy that changes this parameter's definition sets it back to `false`.

## Limits

- 20 images per UTC day (`DAILY_IMAGE_CAP`), one at a time.
- Results are deleted after 30 days. Uploaded photos and garments stay until deleted in the app.
- After replacing the Modal token, redeploy or wait for idle instances to end: running ones keep the old token.
- Each deploy adds an image to the CDK assets repository, at about $0.10 per GB a month. `cdk gc` removes unused ones.
- Deleting the stack keeps the bucket and table.
