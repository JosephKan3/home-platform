process.env["MGMT_ACCOUNT_ID"] ??= "111111111111";
process.env["PLATFORM_ACCOUNT_ID"] ??= "222222222222";

import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { AwsSolutionsChecks } from "cdk-nag";
import { synthesizerFor } from "@josephkan3/config";
import {
  VtonStack,
  gatewayParameterNames,
  modalParameterNames,
  placeholderSourcePath,
} from "../lib/vton-stack.js";

const app = new App();
const stack = new VtonStack(app, "VtonStack", {
  env: { account: "222222222222", region: "us-east-1" },
  synthesizer: synthesizerFor("prod"),
  envName: "prod",
  sourcePath: placeholderSourcePath(),
});
const template = Template.fromStack(stack);

describe("access", () => {
  test("the function URL refuses unsigned requests", () => {
    template.resourceCountIs("AWS::Lambda::Url", 1);
    template.hasResourceProperties("AWS::Lambda::Url", { AuthType: "AWS_IAM" });
  });

  test("only the gateway role may call it, and only through the URL", () => {
    const parameters = template.findParameters("*", { Default: gatewayParameterNames.roleArn });
    const [gatewayRole] = Object.keys(parameters);
    const permissions = Object.values(template.findResources("AWS::Lambda::Permission")).map(
      (p) => (p as { Properties: Record<string, unknown> }).Properties,
    );
    expect(permissions).toHaveLength(2);
    for (const permission of permissions) expect(permission["Principal"]).toEqual({ Ref: gatewayRole });
    expect(permissions).toContainEqual(
      expect.objectContaining({ Action: "lambda:InvokeFunctionUrl", FunctionUrlAuthType: "AWS_IAM" }),
    );
    expect(permissions).toContainEqual(
      expect.objectContaining({ Action: "lambda:InvokeFunction", InvokedViaFunctionUrl: true }),
    );
  });

  test("tells the gateway where the app is", () => {
    template.hasResourceProperties("AWS::SSM::Parameter", { Name: gatewayParameterNames.functionUrl });
  });

  test("every bucket blocks public access", () => {
    template.allResourcesProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      AbacStatus: "Enabled",
    });
  });
});

describe("spending", () => {
  test("the kill switch starts off", () => {
    template.hasResourceProperties("AWS::SSM::Parameter", { Name: "/vton/prod/enabled", Value: "false" });
  });

  test("nothing is billed while idle", () => {
    for (const type of [
      "AWS::EC2::Instance",
      "AWS::EC2::NatGateway",
      "AWS::EC2::VPCEndpoint",
      "AWS::ECS::Service",
      "AWS::ElasticLoadBalancingV2::LoadBalancer",
    ]) {
      template.resourceCountIs(type, 0);
    }
    template.hasResourceProperties("AWS::DynamoDB::Table", { BillingMode: "PAY_PER_REQUEST" });
  });

  test("results, their thumbnails and temporary files expire; uploads don't", () => {
    const [photos] = Object.values(
      template.findResources("AWS::S3::Bucket", { Properties: { LoggingConfiguration: Match.anyValue() } }),
    );
    const { Rules } = (
      photos as {
        Properties: { LifecycleConfiguration: { Rules: Array<{ Prefix: string; ExpirationInDays: number }> } };
      }
    ).Properties.LifecycleConfiguration;
    expect(Object.fromEntries(Rules.map((r) => [r.Prefix, r.ExpirationInDays]))).toEqual({
      "results/": 30,
      "thumbs/results/": 30,
      "tmp/": 1,
    });
  });
});

describe("the function", () => {
  test("has what the app needs, and no secret in its settings", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      PackageType: "Image",
      Architectures: ["arm64"],
      Timeout: 360,
      VpcConfig: Match.absent(),
      Environment: {
        Variables: {
          VTON_BUCKET: Match.anyValue(),
          VTON_TABLE: Match.anyValue(),
          VTON_DAILY_IMAGE_CAP: "20",
          VTON_ENABLED_PARAM: "/vton/prod/enabled",
          VTON_MODAL_TOKEN_ID_PARAM: modalParameterNames.tokenId,
          VTON_MODAL_TOKEN_SECRET_PARAM: modalParameterNames.tokenSecret,
          MODAL_TOKEN_ID: Match.absent(),
          MODAL_TOKEN_SECRET: Match.absent(),
        },
      },
    });
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
    });
  });

  test("can do only what the app does", () => {
    const actions = Object.values(template.findResources("AWS::IAM::Policy")).flatMap((p) =>
      (
        p as { Properties: { PolicyDocument: { Statement: Array<{ Action: string | string[] }> } } }
      ).Properties.PolicyDocument.Statement.flatMap((s) => s.Action),
    );
    expect(actions.sort()).toEqual([
      "dynamodb:GetItem",
      "dynamodb:UpdateItem",
      "logs:CreateLogStream",
      "logs:PutLogEvents",
      "s3:DeleteObject",
      "s3:GetObject",
      "s3:ListBucket",
      "s3:PutObject",
      "ssm:GetParameter",
    ]);
  });
});

test("cdk-nag reports nothing unsuppressed (ADR-0007)", () => {
  const { violations } = new AwsSolutionsChecks(app, { verbose: true }).validateScope(app);
  expect(violations.map((v) => `${v.ruleName}: ${v.violatingResources[0]?.constructPath}`)).toEqual([]);
});
