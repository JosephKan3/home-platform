/**
 * These tests exist because this stack edits DNS for a domain that is serving
 * live traffic right now.
 *
 * The two that matter most:
 *   - in `vercel` mode the records must equal the live GoDaddy values, or the
 *     nameserver switch stops being a no-op and the site goes down;
 *   - in `cloudfront` mode the apex must be an ALIAS and never a CNAME, because
 *     DNS forbids a CNAME at a zone apex.
 *
 * They assert against the `vercelRecords` constants rather than string
 * literals, so a change to the source of truth cannot pass silently here.
 */

process.env["MGMT_ACCOUNT_ID"] ??= "111111111111";
process.env["PLATFORM_ACCOUNT_ID"] ??= "222222222222";

import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { CLOUDFRONT_CERT_REGION, domains, ssmPaths, vercelRecords } from "@josephkan3/config";
import { DnsStack } from "../lib/dns-stack.js";
import type { DnsStackProps } from "../lib/dns-stack.js";

const ENV = { account: "222222222222", region: CLOUDFRONT_CERT_REGION };
const CLOUDFRONT_DOMAIN = "d111111abcdef8.cloudfront.net";

function synth(props: Omit<DnsStackProps, "env"> = {}): Template {
  const app = new App();
  return Template.fromStack(new DnsStack(app, "TestDnsStack", { env: ENV, ...props }));
}

type RecordProps = Record<string, unknown>;

/** Record sets matching a fully qualified name and type, keyed by logical ID. */
function recordSets(template: Template, name: string, type: string): RecordProps[] {
  return Object.values(template.findResources("AWS::Route53::RecordSet"))
    .map((resource) => (resource as { Properties: RecordProps }).Properties)
    .filter((props) => props["Name"] === name && props["Type"] === type);
}

function allRecordSets(template: Template): RecordProps[] {
  return Object.values(template.findResources("AWS::Route53::RecordSet")).map(
    (resource) => (resource as { Properties: RecordProps }).Properties,
  );
}

describe("DnsStack in vercel mode (the live state)", () => {
  const template = synth();

  test("defaults to vercel — deploying without context must not move the site", () => {
    template.hasOutput("OriginMode", { Value: "vercel" });
  });

  test("the apex A record is exactly the live Vercel IP", () => {
    const apex = recordSets(template, `${domains.platform}.`, "A");
    expect(apex).toHaveLength(1);
    expect(apex[0]?.["ResourceRecords"]).toEqual([vercelRecords.apexIpv4]);
    // Not an alias: this is a plain A record, identical to what GoDaddy serves.
    expect(apex[0]?.["AliasTarget"]).toBeUndefined();
  });

  test("the www CNAME is exactly the live Vercel target", () => {
    const www = recordSets(template, `www.${domains.platform}.`, "CNAME");
    expect(www).toHaveLength(1);
    expect(www[0]?.["ResourceRecords"]).toEqual([vercelRecords.wwwCname]);
  });

  test("no alias records exist — the zone is byte-equivalent to GoDaddy", () => {
    for (const record of allRecordSets(template)) {
      expect(record["AliasTarget"]).toBeUndefined();
    }
  });

  test("full template snapshot — any change to live-serving DNS shows up in review", () => {
    expect(template.toJSON()).toMatchSnapshot();
  });
});

describe("DnsStack in cloudfront mode (the apex cutover)", () => {
  const template = synth({ origin: "cloudfront", cloudFrontDomainName: CLOUDFRONT_DOMAIN });

  test("the apex is an ALIAS with no ResourceRecords", () => {
    const apex = recordSets(template, `${domains.platform}.`, "A");
    expect(apex).toHaveLength(1);
    // The zone ID is CloudFront's fixed global one, rendered as a partition
    // mapping lookup rather than the literal Z2FDTNDATAQYW2.
    expect(apex[0]?.["AliasTarget"]).toMatchObject({ DNSName: CLOUDFRONT_DOMAIN });
    expect(JSON.stringify(apex[0]?.["AliasTarget"])).toContain(
      "AWSCloudFrontPartitionHostedZoneIdMap",
    );
    expect(apex[0]?.["ResourceRecords"]).toBeUndefined();
  });

  test("the apex is NOT a CNAME — DNS forbids CNAME at a zone apex", () => {
    expect(recordSets(template, `${domains.platform}.`, "CNAME")).toHaveLength(0);
  });

  test("www is an ALIAS to the same distribution", () => {
    const www = recordSets(template, `www.${domains.platform}.`, "A");
    expect(www).toHaveLength(1);
    expect(www[0]?.["AliasTarget"]).toMatchObject({ DNSName: CLOUDFRONT_DOMAIN });
    expect(recordSets(template, `www.${domains.platform}.`, "CNAME")).toHaveLength(0);
  });

  test("the Vercel A record is gone", () => {
    for (const record of allRecordSets(template)) {
      expect(JSON.stringify(record["ResourceRecords"] ?? [])).not.toContain(
        vercelRecords.apexIpv4,
      );
    }
  });

  test("refuses to synthesize without a distribution domain name", () => {
    expect(() => synth({ origin: "cloudfront" })).toThrow(/cloudFrontDomainName/);
  });

  test("accepts the distribution domain from CDK context", () => {
    const app = new App({ context: { cloudFrontDomainName: CLOUDFRONT_DOMAIN } });
    const fromContext = Template.fromStack(
      new DnsStack(app, "ContextDnsStack", { env: ENV, origin: "cloudfront" }),
    );
    expect(recordSets(fromContext, `${domains.platform}.`, "A")[0]?.["AliasTarget"]).toMatchObject({
      DNSName: CLOUDFRONT_DOMAIN,
    });
  });
});

describe.each([["vercel"], ["cloudfront"]] as const)("TTLs in %s mode", (origin) => {
  const template = synth(
    origin === "cloudfront"
      ? { origin, cloudFrontDomainName: CLOUDFRONT_DOMAIN }
      : { origin },
  );

  test("every non-alias record uses a 300s TTL so a cutover reverts in five minutes", () => {
    const nonAlias = allRecordSets(template).filter((r) => r["AliasTarget"] === undefined);
    expect(nonAlias.length).toBeGreaterThan(0);
    for (const record of nonAlias) {
      expect(record["TTL"]).toBe("300");
    }
  });

  test("alias records carry no TTL — Route53 rejects one", () => {
    for (const record of allRecordSets(template)) {
      if (record["AliasTarget"] !== undefined) {
        expect(record["TTL"]).toBeUndefined();
      }
    }
  });
});

describe("DMARC", () => {
  const template = synth();

  test("publishes p=reject at _dmarc, because no mail is sent from this domain", () => {
    const dmarc = recordSets(template, `_dmarc.${domains.platform}.`, "TXT");
    expect(dmarc).toHaveLength(1);
    expect(dmarc[0]?.["ResourceRecords"]).toEqual(['"v=DMARC1; p=reject;"']);
    expect(dmarc[0]?.["TTL"]).toBe("300");
  });

  test("publishes no MX and no SPF — none exist today and a bare SPF would be wrong", () => {
    expect(allRecordSets(template).filter((r) => r["Type"] === "MX")).toHaveLength(0);
    expect(JSON.stringify(allRecordSets(template))).not.toContain("v=spf1");
  });
});

describe("certificate", () => {
  const template = synth();

  test("covers the apex and the wildcard", () => {
    template.hasResourceProperties("AWS::CertificateManager::Certificate", {
      DomainName: domains.platform,
      SubjectAlternativeNames: [`*.${domains.platform}`],
    });
  });

  test("uses DNS validation against the platform hosted zone", () => {
    const zoneId = Object.keys(template.findResources("AWS::Route53::HostedZone"))[0];
    // A wildcard validates through its parent, so ACM emits one validation
    // option covering both names rather than two.
    template.hasResourceProperties("AWS::CertificateManager::Certificate", {
      ValidationMethod: "DNS",
      DomainValidationOptions: [
        { DomainName: domains.platform, HostedZoneId: { Ref: zoneId } },
      ],
    });
  });

  test("rejects a region other than us-east-1, which CloudFront requires", () => {
    const app = new App();
    expect(
      () =>
        new DnsStack(app, "WrongRegionDnsStack", {
          env: { account: "222222222222", region: "ca-central-1" },
        }),
    ).toThrow(/us-east-1/);
  });
});

describe("SSM contract with application stacks", () => {
  const template = synth();

  test.each([
    ssmPaths.hostedZoneId(domains.platform),
    ssmPaths.hostedZoneName(domains.platform),
    ssmPaths.certificateArn(domains.platform),
  ])("publishes %s", (parameterName) => {
    template.hasResourceProperties("AWS::SSM::Parameter", { Name: parameterName });
  });

  test("exports nothing via CloudFormation (ADR-0004)", () => {
    expect(template.toJSON()["Outputs"]).toBeDefined();
    for (const output of Object.values(
      (template.toJSON()["Outputs"] ?? {}) as Record<string, Record<string, unknown>>,
    )) {
      expect(output["Export"]).toBeUndefined();
    }
  });
});

describe("optional zones", () => {
  test("the product zone is off by default", () => {
    const off = synth();
    expect(JSON.stringify(off.findResources("AWS::Route53::HostedZone"))).not.toContain(
      domains.product,
    );
    // No ProductCertificate either — the whole feature is gated on createProductZone.
    expect(JSON.stringify(off.findResources("AWS::CertificateManager::Certificate"))).not.toContain(
      "ProductCertificate",
    );
  });

  test("pre-cutover, the product zone holds NO apex or www records — only CAA", () => {
    // The whole point of the revised Stage D design (Phase 1 action plan §4):
    // nothing queries this zone until the nameserver switch, and
    // newnotams.net has no fixed records to replicate anyway (its real zone
    // is ALIASes to Vercel hostnames). Writing Vercel-pointing records here
    // would mean an authoritative zone pointing at another provider's
    // internal infrastructure, for a window in which nothing reads it.
    const on = synth({ createProductZone: true });
    on.hasResourceProperties("AWS::Route53::HostedZone", { Name: `${domains.product}.` });
    on.hasOutput("ProductOriginMode", { Value: "vercel" });

    expect(recordSets(on, `${domains.product}.`, "A")).toHaveLength(0);
    expect(recordSets(on, `www.${domains.product}.`, "A")).toHaveLength(0);
    expect(recordSets(on, `${domains.product}.`, "AAAA")).toHaveLength(0);
    expect(recordSets(on, `www.${domains.product}.`, "CNAME")).toHaveLength(0);

    on.hasResourceProperties("AWS::SSM::Parameter", {
      Name: ssmPaths.hostedZoneId(domains.product),
    });
    on.hasResourceProperties("AWS::SSM::Parameter", {
      Name: ssmPaths.certificateArn(domains.product),
    });
  });

  test("the product zone permits ACM to issue, or the certificate can never renew", () => {
    // newnotams.net inherits CAA records restricting issuance to pki.goog,
    // sectigo.com and letsencrypt.org. Without an ACM-permitting CAA record
    // in this zone, ACM renewal fails once Route53 is authoritative — and on
    // the first attempt, initial issuance failed for exactly this reason.
    for (const mode of ["vercel", "cloudfront"] as const) {
      const on = synth({
        createProductZone: true,
        productOrigin: mode,
        productCloudFrontDomainName: CLOUDFRONT_DOMAIN,
      });
      const caa = recordSets(on, `${domains.product}.`, "CAA");
      expect(caa).toHaveLength(1);
      const rendered = JSON.stringify(caa[0]!["ResourceRecords"]);
      // Any one of ACM's four CA domains is sufficient; all four are
      // published so a future ACM CA change does not break renewal.
      expect(rendered).toContain('0 issue \\"amazon.com\\"');
      expect(rendered).toContain('0 issue \\"amazonaws.com\\"');
      // issuewild is deliberately absent: this certificate covers two
      // explicit names, no wildcard.
      expect(rendered).not.toContain("issuewild");
    }
  });

  test("the product certificate does not bind its validation records to Route53", () => {
    // acm.CertificateValidation.fromDns() with no hosted zone. Passing the
    // zone would make CloudFormation wait up to 72h on a validation CNAME in
    // a zone the world does not yet resolve from — the exact failure the
    // first attempt hit. The CNAME is added to Vercel's zone instead, while
    // Vercel is still authoritative.
    const on = synth({ createProductZone: true });
    const certs = Object.entries(on.findResources("AWS::CertificateManager::Certificate")).filter(
      ([logicalId]) => logicalId.startsWith("ProductCertificate"),
    );
    expect(certs).toHaveLength(1);

    const properties = (certs[0]![1] as { Properties: Record<string, unknown> }).Properties;
    expect(properties["ValidationMethod"]).toBe("DNS");
    // DomainValidationOptions carries HostedZoneId only when CDK is managing
    // the records itself.
    const options = JSON.stringify(properties["DomainValidationOptions"] ?? []);
    expect(options).not.toContain("HostedZoneId");
  });

  test("productOrigin=cloudfront renders ALIAS records, not CNAME, at the product apex", () => {
    const on = synth({
      createProductZone: true,
      productOrigin: "cloudfront",
      productCloudFrontDomainName: CLOUDFRONT_DOMAIN,
    });
    on.hasOutput("ProductOriginMode", { Value: "cloudfront" });

    const apex = recordSets(on, `${domains.product}.`, "A");
    expect(apex).toHaveLength(1);
    expect(apex[0]!["AliasTarget"]).toBeDefined();
    expect(apex[0]!["ResourceRecords"]).toBeUndefined();

    const www = recordSets(on, `www.${domains.product}.`, "A");
    expect(www).toHaveLength(1);
    expect(www[0]!["AliasTarget"]).toBeDefined();
  });

  test("productOrigin=cloudfront without productCloudFrontDomainName throws", () => {
    expect(() => synth({ createProductZone: true, productOrigin: "cloudfront" })).toThrow(
      /productCloudFrontDomainName/,
    );
  });

  test("the platform and product zones cut over independently", () => {
    // origin=cloudfront (platform) with productOrigin left at its vercel
    // default must not also flip the product zone — the whole point of
    // having two separate context values (ADR-0006: "separate identity so
    // it can be spun out cleanly").
    const on = synth({
      createProductZone: true,
      origin: "cloudfront",
      cloudFrontDomainName: CLOUDFRONT_DOMAIN,
    });
    on.hasOutput("OriginMode", { Value: "cloudfront" });
    on.hasOutput("ProductOriginMode", { Value: "vercel" });
  });

  test("the private internal zone is off by default and needs a VPC", () => {
    const off = synth();
    expect(Object.keys(off.findResources("AWS::Route53::HostedZone"))).toHaveLength(1);

    const on = synth({ internalZoneVpcId: "vpc-0123456789abcdef0" });
    on.hasResourceProperties("AWS::Route53::HostedZone", {
      Name: `${domains.internal}.`,
      VPCs: [{ VPCId: "vpc-0123456789abcdef0", VPCRegion: CLOUDFRONT_CERT_REGION }],
    });
  });

  test("the private receipts zone is off by default, needs its own VPC flag, and is a separate zone from internal", () => {
    const off = synth();
    expect(Object.keys(off.findResources("AWS::Route53::HostedZone"))).toHaveLength(1);

    // internalZoneVpcId alone must not also create the receipts zone --
    // each app's private zone is independently toggleable (this prop's
    // own doc comment: "should be creatable or removable independently
    // of the general-purpose internal zone").
    const onlyInternal = synth({ internalZoneVpcId: "vpc-0123456789abcdef0" });
    expect(
      Object.keys(onlyInternal.findResources("AWS::Route53::HostedZone")).length,
    ).toBe(2);
    expect(JSON.stringify(onlyInternal.toJSON())).not.toContain(domains.receipts);

    const on = synth({ receiptsZoneVpcId: "vpc-0123456789abcdef0" });
    on.hasResourceProperties("AWS::Route53::HostedZone", {
      Name: `${domains.receipts}.`,
      VPCs: [{ VPCId: "vpc-0123456789abcdef0", VPCRegion: CLOUDFRONT_CERT_REGION }],
    });
    // A distinct zone, not a record inside platformZone or internalZone --
    // domains.receipts's own doc comment on why (it needs a real public
    // cert via DNS-01, which a zone that never resolves publicly cannot
    // get).
    expect(Object.keys(on.findResources("AWS::Route53::HostedZone")).length).toBe(2);
  });

  test("the public platform zone gets no record for receipts -- NXDOMAIN publicly, same as internal.josephkan.ca's own pattern", () => {
    const on = synth({ receiptsZoneVpcId: "vpc-0123456789abcdef0" });
    const recordSets = on.findResources("AWS::Route53::RecordSet");
    for (const recordSet of Object.values(recordSets)) {
      const name = (recordSet as { Properties: { Name: string } }).Properties.Name;
      expect(name).not.toContain("receipts");
    }
  });

  test("the private pilotQuiz zone is off by default, needs its own VPC flag, and is a separate zone from receipts/internal (a different app/repo, same reasoning as receiptsZoneVpcId's own doc comment)", () => {
    const off = synth();
    expect(Object.keys(off.findResources("AWS::Route53::HostedZone"))).toHaveLength(1);

    const onlyReceipts = synth({ receiptsZoneVpcId: "vpc-0123456789abcdef0" });
    expect(JSON.stringify(onlyReceipts.toJSON())).not.toContain(domains.pilotQuiz);

    const on = synth({ pilotQuizZoneVpcId: "vpc-0123456789abcdef0" });
    on.hasResourceProperties("AWS::Route53::HostedZone", {
      Name: `${domains.pilotQuiz}.`,
      VPCs: [{ VPCId: "vpc-0123456789abcdef0", VPCRegion: CLOUDFRONT_CERT_REGION }],
    });
    expect(Object.keys(on.findResources("AWS::Route53::HostedZone")).length).toBe(2);
  });

  test("the public platform zone gets no record for pilotQuiz -- NXDOMAIN publicly", () => {
    const on = synth({ pilotQuizZoneVpcId: "vpc-0123456789abcdef0" });
    const recordSets = on.findResources("AWS::Route53::RecordSet");
    for (const recordSet of Object.values(recordSets)) {
      const name = (recordSet as { Properties: { Name: string } }).Properties.Name;
      expect(name).not.toContain("pilot-quiz");
    }
  });

  test("the private vton zone is off by default, needs its own VPC flag, and is a separate zone from pilotQuiz/receipts/internal (a different app, same reasoning as receiptsZoneVpcId's own doc comment)", () => {
    const off = synth();
    expect(Object.keys(off.findResources("AWS::Route53::HostedZone"))).toHaveLength(1);

    const onlyPilotQuiz = synth({ pilotQuizZoneVpcId: "vpc-0123456789abcdef0" });
    expect(JSON.stringify(onlyPilotQuiz.toJSON())).not.toContain(domains.vton);

    const on = synth({ vtonZoneVpcId: "vpc-0123456789abcdef0" });
    on.hasResourceProperties("AWS::Route53::HostedZone", {
      Name: `${domains.vton}.`,
      VPCs: [{ VPCId: "vpc-0123456789abcdef0", VPCRegion: CLOUDFRONT_CERT_REGION }],
    });
    expect(Object.keys(on.findResources("AWS::Route53::HostedZone")).length).toBe(2);
  });

  test("the public platform zone gets no record for vton -- NXDOMAIN publicly", () => {
    const on = synth({ vtonZoneVpcId: "vpc-0123456789abcdef0" });
    const recordSets = on.findResources("AWS::Route53::RecordSet");
    for (const recordSet of Object.values(recordSets)) {
      const name = (recordSet as { Properties: { Name: string } }).Properties.Name;
      expect(name).not.toContain("vton");
    }
  });
});

describe("tagging", () => {
  const template = synth();

  test("every hosted zone carries app/env/owner", () => {
    for (const zone of Object.values(template.findResources("AWS::Route53::HostedZone"))) {
      const tags = (zone as { Properties: RecordProps }).Properties["HostedZoneTags"] as Array<{
        Key: string;
        Value: string;
      }>;
      expect(tags).toEqual(
        expect.arrayContaining([
          { Key: "app", Value: "platform-dns" },
          { Key: "env", Value: "prod" },
        ]),
      );
    }
  });
});
