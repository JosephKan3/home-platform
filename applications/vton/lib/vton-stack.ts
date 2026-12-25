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

import { CfnOutput, Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import { Platform } from "aws-cdk-lib/aws-ecr-assets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { DEFAULT_OWNER, applyPlatformTags, profileFor } from "@josephkan3/config";
import { flattenForNagId, suppressNagRules } from "@josephkan3/constructs";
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
}

/** The app checked out next to this repository. Override with `-c vtonSourcePath=`. */
export function defaultSourcePath(): string {
  return path.resolve(__dirname, "..", "..", "..", "..", "VTON");
}

export function placeholderSourcePath(): string {
  return path.join(__dirname, "..", "placeholder");
}
