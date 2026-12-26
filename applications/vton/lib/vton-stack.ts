/**
 * VtonStack: the virtual try-on web app as one container Lambda.
 *
 *   browser -> Tailscale -> private gateway -> signed request -> this Lambda
 *           -> S3 (photos), DynamoDB (daily count), Modal (GPU, outside AWS)
 *
 * The function URL is a public address, because AWS has no private mode for
 * them. It uses AWS_IAM auth and allows only the gateway's role, so Lambda
 * refuses everyone else before any code runs. The gateway is
 * PrivateGatewayStack in JosephKan3/pilot-receipts-platform; deploy it first.
 *
 * The Lambda is not in the VPC (ADR-0002). It needs outbound internet to reach
 * Modal, and the isolated subnets have none.
 *
 * Almost all of the possible cost is GPU time on Modal, which AWS budgets can't
 * see. The limits on it are the Modal workspace budget (set by hand), the daily
 * image cap and the kill switch below.
 */

import { CfnOutput, CfnParameter, Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import { Platform } from "aws-cdk-lib/aws-ecr-assets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { DEFAULT_OWNER, applyPlatformTags, domains, profileFor, ssmPaths } from "@josephkan3/config";
import { flattenForNagId, suppressNagRules, suppressNagRulesAtPath } from "@josephkan3/constructs";
import * as path from "node:path";
import type { Env, EnvProfile } from "@josephkan3/config";
import type { StackProps } from "aws-cdk-lib";
import type { Construct } from "constructs";

export const APP_NAME = "vton";

/** The contract with PrivateGatewayStack (ADR-0004: SSM, never an export). */
export const gatewayParameterNames = {
  roleArn: "/platform/prod/gateway/role-arn",
  functionUrl: `/platform/prod/gateway/routes/${APP_NAME}/function-url`,
} as const;

/** SecureStrings, seeded by hand. See the README. */
export const modalParameterNames = {
  tokenId: `/${APP_NAME}/prod/modal-token-id`,
  tokenSecret: `/${APP_NAME}/prod/modal-token-secret`,
} as const;

/** The kill switch. Image requests run only while this is "true". */
export const ENABLED_PARAMETER = `/${APP_NAME}/prod/enabled`;

/** Images per UTC day, every sample counted. */
export const DAILY_IMAGE_CAP = 20;

const RESULTS_EXPIRY = Duration.days(30);

export interface VtonStackProps extends StackProps {
  readonly envName: Env;
  /** Directory with the app's Dockerfile. Its .dockerignore keeps photos out of the image. */
  readonly sourcePath: string;
}

export class VtonStack extends Stack {
  readonly bucket: s3.Bucket;
  readonly table: dynamodb.Table;
  readonly fn: lambda.DockerImageFunction;

  constructor(scope: Construct, id: string, props: VtonStackProps) {
    super(scope, id, props);
    const profile = profileFor(props.envName);

    this.bucket = this.createBucket(profile);
    this.table = new dynamodb.Table(this, "UsageTable", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: profile.pointInTimeRecovery,
      },
      removalPolicy: profile.removalPolicy,
    });

    // Starts off, so a first deploy can't spend anything. Turn it on with
    // `aws ssm put-parameter --overwrite`. CloudFormation only writes the value
    // again if this resource changes, and then it goes back to off.
    new ssm.StringParameter(this, "Enabled", {
      parameterName: ENABLED_PARAMETER,
      stringValue: "false",
      description: "VTON kill switch. Image requests run only while this is true.",
    });

    this.fn = this.createFunction(profile, props.sourcePath);
    this.exposeToGateway();
    this.addCaddyVhost();

    applyPlatformTags(this, { app: APP_NAME, env: profile.env, owner: DEFAULT_OWNER });

    new CfnOutput(this, "BucketName", { value: this.bucket.bucketName });
  }

  /** Personal photos: private, not versioned, so deleting one really deletes it. */
  private createBucket(profile: EnvProfile): s3.Bucket {
    const accessLogs = new s3.Bucket(this, "AccessLogs", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: profile.removalPolicy,
      abacStatus: true,
      lifecycleRules: [{ id: "ExpireAccessLogs", expiration: Duration.days(90) }],
    });

    return new s3.Bucket(this, "Photos", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      serverAccessLogsBucket: accessLogs,
      removalPolicy: profile.removalPolicy,
      // Required for the dev permissions boundary's tag condition to apply.
      abacStatus: true,
      lifecycleRules: [
        // The app leaves these to S3 and doesn't delete old results itself.
        { id: "ExpireResults", prefix: "results/", expiration: RESULTS_EXPIRY },
        { id: "ExpireResultThumbs", prefix: "thumbs/results/", expiration: RESULTS_EXPIRY },
        { id: "ExpireTemporary", prefix: "tmp/", expiration: Duration.days(1) },
      ],
    });
  }

  private createFunction(profile: EnvProfile, sourcePath: string): lambda.DockerImageFunction {
    const logGroup = new logs.LogGroup(this, "Logs", {
      retention: profile.logRetention,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const parameters = [modalParameterNames.tokenId, modalParameterNames.tokenSecret, ENABLED_PARAMETER];

    const role = new iam.Role(this, "FunctionRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      description: "VTON web app: its own logs, photos, usage table and settings.",
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
        resources: [`${logGroup.logGroupArn}:log-stream:*`],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
        resources: [this.bucket.arnForObjects("*")],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({ actions: ["s3:ListBucket"], resources: [this.bucket.bucketArn] }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:GetItem", "dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
      }),
    );
    // SecureStrings here use the AWS-managed SSM key, which needs no KMS grant.
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: parameters.map(
          (name) => `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${name}`,
        ),
      }),
    );
    suppressNagRules(role, [
      {
        id: `AwsSolutions-IAM5[Resource::${flattenForNagId(this, logGroup.logGroupArn)}:log-stream:*]`,
        reason:
          "Lambda names its log streams itself. The wildcard covers only this function's own " +
          "log group, narrower than the AWS managed policy it replaces (ADR-0007).",
      },
      {
        id: `AwsSolutions-IAM5[Resource::${flattenForNagId(this, this.bucket.bucketArn)}/*]`,
        reason:
          "The app creates object names at run time. The wildcard covers only this app's own " +
          "bucket, which holds nothing else (ADR-0007).",
      },
    ]);

    return new lambda.DockerImageFunction(this, "Web", {
      code: lambda.DockerImageCode.fromImageAsset(sourcePath, { platform: Platform.LINUX_ARM64 }),
      architecture: lambda.Architecture.ARM_64,
      // Garment cutouts run on the CPU here. 3008 MB is the most that an account
      // without a raised Lambda limit allows.
      memorySize: 3008,
      // Longer than the app's own 5-minute limit on a Modal job.
      timeout: Duration.minutes(6),
      role,
      logGroup,
      description: "VTON web app and API. Reached through the private gateway.",
      environment: {
        VTON_BUCKET: this.bucket.bucketName,
        VTON_TABLE: this.table.tableName,
        VTON_DAILY_IMAGE_CAP: String(DAILY_IMAGE_CAP),
        VTON_ENABLED_PARAM: ENABLED_PARAMETER,
        VTON_MODAL_TOKEN_ID_PARAM: modalParameterNames.tokenId,
        VTON_MODAL_TOKEN_SECRET_PARAM: modalParameterNames.tokenSecret,
      },
    });
  }

  private exposeToGateway(): void {
    const url = this.fn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });

    // Read at deploy time, so this fails cleanly if the gateway isn't deployed.
    const gatewayRole = new iam.ArnPrincipal(
      ssm.StringParameter.valueForStringParameter(this, gatewayParameterNames.roleArn),
    );
    // A function URL call needs both permissions. The second is limited to calls
    // that come through the URL.
    this.fn.addPermission("GatewayInvokeUrl", {
      principal: gatewayRole,
      action: "lambda:InvokeFunctionUrl",
      functionUrlAuthType: lambda.FunctionUrlAuthType.AWS_IAM,
    });
    this.fn.addPermission("GatewayInvoke", {
      principal: gatewayRole,
      action: "lambda:InvokeFunction",
      invokedViaFunctionUrl: true,
    });

    new ssm.StringParameter(this, "FunctionUrl", {
      parameterName: gatewayParameterNames.functionUrl,
      stringValue: url.url,
      description: "Where the private gateway sends VTON requests.",
    });
  }

  /**
   * This app's own real, publicly-trusted HTTPS: `vton.josephkan.ca`, via
   * the same Caddy-on-the-gate-server pattern `pilot-receipts-platform`'s
   * `PilotReceiptsStack.addCaddyVhost` and `pilot-quiz-platform`'s
   * `PilotQuizStack` equivalent already use — `CaddyStack` (that other
   * repo) only installs Caddy itself, and each app's own stack owns its
   * own `sites-enabled/` vhost plus its own DNS-01 IAM grant, scoped to
   * its own domain's `_acme-challenge` TXT record only.
   *
   * The reverse_proxy target is `localhost:18443` — NOT a new route: it is
   * the exact same local port `PrivateGatewayStack`'s own proxy process
   * already listens on for the `tailscale serve --https=8443` path (see
   * that stack's `GATEWAY_ROUTES`/`LOCAL_PORT_OFFSET`: 8443 + 10_000). That
   * proxy already does the hard part — reading the real function URL from
   * SSM at request time and signing with the gate server's own role — so
   * this vhost only adds a second, real-domain front door onto the
   * identical already-signing listener, not a second signing path.
   *
   * This stack never references the gate server instance (see this file's
   * own header on why: `PilotReceiptsStack` can replace it on any AMI
   * update), so both the gate server's role name and its private IP are
   * deploy-time parameters, not references — same pattern `PilotQuizStack`
   * already established for the identical problem in a different repo.
   */
  private addCaddyVhost(): void {
    const roleName = new CfnParameter(this, "GateServerRoleName", {
      type: "String",
      minLength: 1,
      description: "Physical name of pilot-receipts-platform's PilotReceiptsStack GateServerRole.",
    });
    // "VtonGateServerRole", not "GateServerRole" -- a real deploy collision
    // found live on CaddyStack (a different repo) with the exact same bug
    // shape: CDK's default name for the inline policy a grant creates on
    // an imported role is unique only within a stack's own relative
    // construct-path hash, not across stacks, so this construct id would
    // otherwise collide with pilot-quiz-platform's own identical
    // "GateServerRole" import of the same real role. Confirmed directly
    // against the real role before deploying this: `aws iam
    // list-role-policies` already shows both `CaddyGateServerRolePolicy*`
    // (after that fix) and `GateServerRolePolicy*` (pilot-quiz-platform's,
    // unrenamed since it is the first of this shape and owns that name) --
    // this stack needs its own distinct name, not a third collision on
    // the unrenamed one.
    const role = iam.Role.fromRoleName(this, "VtonGateServerRole", roleName.valueAsString);

    const platformZoneId = new CfnParameter(this, "PlatformZoneId", {
      type: "String",
      minLength: 1,
      description: `Route53 hosted zone ID for ${domains.platform} (home-platform's own DnsStack). ` +
        "Needed for the Caddy vhost's DNS-01 challenge TXT record.",
    }).valueAsString;

    // Same deploy-time-parameter reasoning as GateServerRoleName above:
    // this repo never references the gate server instance itself, so it
    // has no CloudFormation attribute to read the instance's private IP
    // from -- it is passed in instead, the same value
    // pilot-receipts-platform's own PilotReceiptsStack.GateServerPrivateIp
    // CfnOutput already exposes (and the exact pattern PilotQuizStack's
    // identical parameter already established for the identical problem).
    const gateServerPrivateIp = new CfnParameter(this, "GateServerPrivateIp", {
      type: "String",
      minLength: 1,
      description: "Private IP of pilot-receipts-platform's PilotReceiptsStack GateServer " +
        "(its own GateServerPrivateIp output). Used for this app's own A record.",
    }).valueAsString;

    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["route53:ListHostedZonesByName", "route53:ListHostedZones"],
        resources: ["*"],
      }),
    );
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["route53:ListResourceRecordSets"],
        resources: [`arn:${this.partition}:route53:::hostedzone/${platformZoneId}`],
      }),
    );
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["route53:GetChange"],
        resources: [`arn:${this.partition}:route53:::change/*`],
      }),
    );
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["route53:ChangeResourceRecordSets"],
        resources: [`arn:${this.partition}:route53:::hostedzone/${platformZoneId}`],
        conditions: {
          "ForAllValues:StringEquals": { "route53:ChangeResourceRecordSetsRecordTypes": ["TXT"] },
          "ForAllValues:StringLike": {
            "route53:ChangeResourceRecordSetsNormalizedRecordNames": [`_acme-challenge.${domains.vton}`],
          },
        },
      }),
    );

    // AwsSolutions-IAM5: an *imported* role's grants have no CfnPolicy
    // reference to attach a suppression to directly -- same
    // "no reference to reach for" case `pilot-quiz-platform`'s identical
    // suppression documents, confirmed again here by the synth error's own
    // construct path. The route53:* findings are caddy-dns/route53's own
    // documented minimal policy (ADR-0007): `Resource: "*"` on the two
    // List actions because neither has resource-level permissions in
    // AWS's own IAM reference for Route53; `change/*` on GetChange because
    // a change ID is generated at request time and cannot be known in
    // advance. The actual record mutation is scoped to one hosted zone and
    // one record name by the ChangeResourceRecordSets statement above.
    suppressNagRulesAtPath(this, `${this.node.path}/VtonGateServerRole/Policy/Resource`, [
      {
        id: "AwsSolutions-IAM5[Resource::*]",
        reason:
          "caddy-dns/route53's own documented policy (ADR-0007): ListHostedZonesByName/" +
          "ListHostedZones have no resource-level permissions in AWS's own IAM reference for " +
          "Route53 -- '*' is the only valid value, not a broadening choice.",
      },
      {
        id: "AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:route53:::change/*]",
        reason:
          "caddy-dns/route53's own documented policy (ADR-0007): a change ID is generated by " +
          "ChangeResourceRecordSets at request time and cannot be known in advance to scope " +
          "GetChange to a specific one. The actual record mutation is scoped to one hosted " +
          "zone and one record name by the ChangeResourceRecordSets statement above.",
      },
    ]);

    const installVhost = new ssm.CfnAssociation(this, "InstallCaddyVhost", {
      name: "AWS-RunShellScript",
      associationName: "vton-caddy-vhost",
      targets: [{ key: "tag:Name", values: ["PilotReceiptsStack/GateServer"] }],
      parameters: {
        commands: [
          "set -eu",
          "mkdir -p /etc/caddy/sites-enabled",
          // Same reasoning as PilotReceiptsStack.addCaddyVhost's and
          // PilotQuizStack's identical line: binds the real VPC interface,
          // not 0.0.0.0, because tailscaled already listens on :443 on the
          // tailscale0 interface for tailscale serve's own *.ts.net HTTPS.
          "ENS5_IP=$(ip -4 -o addr show ens5 | awk '{print $4}' | cut -d/ -f1)",
          [
            "cat <<EOF > /etc/caddy/sites-enabled/vton.caddy",
            `${domains.vton} {`,
            "\tbind $ENS5_IP",
            "\ttls {",
            "\t\tdns route53 {",
            `\t\t\thosted_zone_id ${platformZoneId}`,
            "\t\t}",
            // Same reasoning as the other two apps' identical line:
            // Caddy's own ACME propagation check must use a real public
            // resolver, not this instance's Tailscale-aware default.
            "\tresolvers 8.8.8.8 8.8.4.4",
            "\t}",
            // 18443, not 8443: the local port PrivateGatewayStack's own
            // proxy listens on (httpsPort + LOCAL_PORT_OFFSET), which
            // already reads the real function URL from SSM and signs each
            // request with the gate server's role. This vhost is a second
            // front door onto that same listener, not a second signer.
            "\treverse_proxy localhost:18443",
            "}",
            "EOF",
          ].join("\n"),
          "systemctl reload caddy || systemctl restart caddy",
          "sleep 5",
          "systemctl is-active caddy",
        ],
        executionTimeout: ["300"],
      },
      // A broken vhost (bad hosted_zone_id, DNS-01 permission problem,
      // etc.) fails this association's own deploy instead of silently
      // leaving the previous certificate to expire unnoticed.
      waitForSuccessTimeoutSeconds: 300,
    });
    installVhost.node.addDependency(role);

    this.addDnsRecord(gateServerPrivateIp);
  }

  /**
   * Apex A record for `vton.josephkan.ca`, in the private hosted zone this
   * repo's own `infrastructure/dns`'s `DnsStack` already created for it --
   * same pattern as `pilot-quiz-platform`'s `PilotQuizStack.addDnsRecord`
   * for `pilot-quiz.josephkan.ca`. The zone is imported by ID (never
   * `HostedZone.fromLookup`, which needs real AWS credentials at synth
   * time and would break CI) via `ssmPaths.hostedZoneId`, the exact seam
   * `DnsStack` publishes for this.
   */
  private addDnsRecord(gateServerPrivateIp: string): void {
    const zoneId = ssm.StringParameter.valueForStringParameter(
      this,
      ssmPaths.hostedZoneId(domains.vton),
    );
    const zone = route53.PrivateHostedZone.fromHostedZoneAttributes(this, "VtonZone", {
      hostedZoneId: zoneId,
      zoneName: domains.vton,
    });
    new route53.ARecord(this, "VtonRecord", {
      zone,
      target: route53.RecordTarget.fromIpAddresses(gateServerPrivateIp),
      ttl: Duration.minutes(5),
    });
  }
}

/** The app checked out next to this repository. Override with `-c vtonSourcePath=`. */
export function defaultSourcePath(): string {
  return path.resolve(__dirname, "..", "..", "..", "..", "VTON");
}

export function placeholderSourcePath(): string {
  return path.join(__dirname, "..", "placeholder");
}
