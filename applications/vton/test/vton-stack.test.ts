process.env["MGMT_ACCOUNT_ID"] ??= "111111111111";
process.env["PLATFORM_ACCOUNT_ID"] ??= "222222222222";

import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { domains } from "@josephkan3/config";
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

function scriptFor(associationName: string): string {
  const associations = template.findResources("AWS::SSM::Association");
  const [, association] = Object.entries(associations).find(
    ([, a]) =>
      (a as { Properties: { AssociationName?: string } }).Properties.AssociationName === associationName,
  )!;
  return JSON.stringify(
    (association as { Properties: { Parameters: { commands: unknown } } }).Properties.Parameters.commands,
  );
}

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

  test("can do only what the app does -- scoped to the Lambda's own role policy, not the imported gate server role's (that one's route53 grant belongs to addCaddyVhost, a separate concern)", () => {
    const policies = template.findResources("AWS::IAM::Policy");
    const functionPolicy = Object.values(policies).find((p) =>
      JSON.stringify(p).includes("FunctionRole"),
    ) as { Properties: { PolicyDocument: { Statement: Array<{ Action: string | string[] }> } } };
    const actions = functionPolicy.Properties.PolicyDocument.Statement.flatMap((s) => s.Action);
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

describe("the app's own Caddy vhost (addCaddyVhost)", () => {
  test("requires the real GateServerRoleName, PlatformZoneId, and GateServerPrivateIp parameters -- this repo never references the gate server instance directly", () => {
    const params = template.toJSON().Parameters as Record<string, { Type: string }>;
    expect(params["GateServerRoleName"]).toBeDefined();
    expect(params["PlatformZoneId"]).toBeDefined();
    expect(params["GateServerPrivateIp"]).toBeDefined();
  });

  test("writes its own sites-enabled/vton.caddy vhost on the real gate server, waiting for success", () => {
    template.hasResourceProperties("AWS::SSM::Association", {
      AssociationName: "vton-caddy-vhost",
      Targets: [{ Key: "tag:Name", Values: ["PilotReceiptsStack/GateServer"] }],
      WaitForSuccessTimeoutSeconds: 300,
    });
  });

  test("the vhost configures the real domain, DNS-01 via route53, and proxies to the private gateway's own already-signing local port (18443) -- not a second signer", () => {
    const script = scriptFor("vton-caddy-vhost");
    expect(script).toContain(`${domains.vton} {`);
    expect(script).toContain("dns route53");
    expect(script).toContain("reverse_proxy localhost:18443");
  });

  test("explicitly sets hosted_zone_id in the vhost (to the real PlatformZoneId parameter, not a literal)", () => {
    const script = scriptFor("vton-caddy-vhost");
    expect(script).toContain("hosted_zone_id ");
    expect(script).toContain('{"Ref":"PlatformZoneId"}');
  });

  test("uses public DNS resolvers (8.8.8.8, 8.8.4.4) for the ACME propagation check", () => {
    const script = scriptFor("vton-caddy-vhost");
    expect(script).toContain("resolvers 8.8.8.8 8.8.4.4");
  });

  test("binds to the real VPC interface (ens5), not 0.0.0.0", () => {
    const script = scriptFor("vton-caddy-vhost");
    expect(script).toContain("ip -4 -o addr show ens5");
    expect(script).toContain("bind $ENS5_IP");
    expect(script).not.toMatch(/bind \d+\.\d+\.\d+\.\d+/);
  });

  test("the DNS-01 IAM policy on the imported gate server role is scoped to TXT-only, under _acme-challenge for this one domain", () => {
    const policies = template.findResources("AWS::IAM::Policy");
    const gateServerPolicy = Object.values(policies).find((p) =>
      JSON.stringify(p).includes("route53:ChangeResourceRecordSets"),
    ) as { Properties: { PolicyDocument: { Statement: Array<Record<string, unknown>> } } } | undefined;
    expect(gateServerPolicy).toBeDefined();

    const statements = gateServerPolicy!.Properties.PolicyDocument.Statement;
    const changeStatement = statements.find(
      (s) => s["Action"] === "route53:ChangeResourceRecordSets",
    ) as { Condition: Record<string, Record<string, string[]>> } | undefined;
    expect(changeStatement).toBeDefined();
    expect(
      changeStatement!.Condition["ForAllValues:StringEquals"]!["route53:ChangeResourceRecordSetsRecordTypes"],
    ).toEqual(["TXT"]);
    expect(
      changeStatement!.Condition["ForAllValues:StringLike"]!["route53:ChangeResourceRecordSetsNormalizedRecordNames"],
    ).toEqual([`_acme-challenge.${domains.vton}`]);
  });
});

describe("the apex A record for vton.josephkan.ca", () => {
  test("creates an apex A record pointing at the real GateServerPrivateIp parameter, not a literal IP", () => {
    template.hasResourceProperties("AWS::Route53::RecordSet", {
      Name: `${domains.vton}.`,
      Type: "A",
      ResourceRecords: [{ Ref: "GateServerPrivateIp" }],
    });
  });

  test("does NOT create a new hosted zone -- vton.josephkan.ca is infrastructure/dns's own DnsStack's resource", () => {
    template.resourceCountIs("AWS::Route53::HostedZone", 0);
  });

  test("exactly one A record exists", () => {
    template.resourceCountIs("AWS::Route53::RecordSet", 1);
  });
});

test("cdk-nag reports nothing unsuppressed (ADR-0007)", () => {
  const { violations } = new AwsSolutionsChecks(app, { verbose: true }).validateScope(app);
  expect(violations.map((v) => `${v.ruleName}: ${v.violatingResources[0]?.constructPath}`)).toEqual([]);
});
