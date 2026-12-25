# VTON

The virtual try-on web app as one container Lambda, reachable only over Tailscale through the private gateway (`PrivateGatewayStack` in `pilot-receipts-platform`). The GPU runs on Modal, outside AWS. The app's source is in its own repository.

Address: `https://pilot-receipts-gate-1.tail766a6a.ts.net:8443`

## First deploy

1. Set the Modal workspace budget. It is the only hard limit on GPU spend.
2. Deploy `PrivateGatewayStack`. `VtonStack` reads its role from SSM and fails without it.
3. Save a Modal token as two SecureStrings with the default key. The leading space keeps it out of shell history in most shells.

   ```
    aws ssm put-parameter --type SecureString --name /vton/prod/modal-token-id --value ...
    aws ssm put-parameter --type SecureString --name /vton/prod/modal-token-secret --value ...
   ```

4. Run the "Deploy VTON" workflow. It builds the image, starts it once as a check, then deploys.
5. Open the address and upload one garment. This tests background removal, which runs on ARM64 and can't be proved before a real deploy.
6. Turn image requests on.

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
