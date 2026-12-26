/**
 * DnsStack — Route53 hosted zones, records and the platform ACM certificate
 * (Phase 0 action plan §5 Stage D and §8 Stage G, ADR-0006).
 *
 * The design constraint that shapes this entire file: `josephkan.ca` is LIVE,
 * serving the personal site from Vercel with DNS hosted at GoDaddy. The
 * migration to Route53 must be a no-op at the moment the nameservers change,
 * which means this stack must be able to render a zone whose contents are
 * byte-identical to what GoDaddy serves today, and then — as a separate,
 * independently reversible step — flip the apex to CloudFront.
 *
 * That is what `OriginMode` is. It is not configurability for its own sake; it
 * is the seam that separates "DNS migration" from "hosting migration" so that
 * either can be rolled back without the other.
 */

import { CfnOutput, Duration, Fn, Stack } from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as route53 from "aws-cdk-lib/aws-route53";
import { CloudFrontTarget } from "aws-cdk-lib/aws-route53-targets";
import * as ssm from "aws-cdk-lib/aws-ssm";
import {
  CLOUDFRONT_CERT_REGION,
  DEFAULT_OWNER,
  applyPlatformTags,
  domains,
  ssmPaths,
  vercelRecords,
} from "@josephkan3/config";
import type { StackProps } from "aws-cdk-lib";
import type { Construct } from "constructs";

/**
 * Where the apex and `www` point.
 *
 * - `vercel`     — replicates the live GoDaddy records exactly. Safe to deploy
 *                  before, during and after the nameserver switch.
 * - `cloudfront` — the apex cutover (Stage G1). ALIAS records, because DNS
 *                  forbids a CNAME at a zone apex.
 */
export type OriginMode = "vercel" | "cloudfront";

/**
 * Every non-alias record uses this TTL, deliberately.
 *
 * A 300s TTL is what makes the apex cutover reversible in five minutes without
 * touching nameservers. It is the entire reason Stage D3 (nameserver switch)
 * and Stage G1 (apex flip) can be separate, independently revertible events.
 * Do not raise it.
 */
const RECORD_TTL = Duration.minutes(5);

/**
 * CA domain names ACM issues under. Any one of these in an `issue` CAA record
 * is sufficient; ACM's documentation lists all four as equivalent
 * (`docs.aws.amazon.com/acm/latest/userguide/setup.html`, verified — not
 * assumed). All four are published so a future ACM change of issuing CA does
 * not silently break renewal.
 *
 * Only `issue`, not `issuewild`: the product certificate covers
 * `newnotams.net` and `www.newnotams.net` as explicit names, with no wildcard.
 * (The platform zone's certificate IS a wildcard, but `josephkan.ca` has no
 * CAA records at all, so nothing there restricts ACM.)
 */
const ACM_CAA_VALUES = ["amazon.com", "amazontrust.com", "awstrust.com", "amazonaws.com"];

export interface DnsStackProps extends StackProps {
  /**
   * Apex/www origin. Defaults to `vercel` — the live state.
   *
   * Flipping this to `cloudfront` IS the apex cutover. It should be a one-line
   * context change and nothing else.
   */
  readonly origin?: OriginMode;

  /**
   * CloudFront distribution domain name (`dxxxx.cloudfront.net`). Required
   * when `origin` is `cloudfront`.
   *
   * The distribution lives in `applications/personal-site`, a different package
   * across the ADR-0004 seam, so this value must NOT arrive via a
   * CloudFormation cross-stack export: an export makes the exporting stack
   * undeletable and forces lockstep deploys of app and platform.
   *
   * It is passed in explicitly (prop, normally sourced from CDK context) rather
   * than read with `StringParameter.valueFromLookup`. Both avoid the export;
   * the difference is that a lookup resolves against live AWS at synth time and
   * caches into `cdk.context.json`, so the rendered template depends on ambient
   * credentials and on cache freshness. For the single highest-risk record
   * change in Phase 0 the value should instead be visible in the diff of the
   * commit that performs the cutover, and identical whether synthesized in CI,
   * locally, or with no credentials at all.
   *
   * The reverse direction — application stacks consuming zone ID, zone name and
   * certificate ARN — does use SSM, via the parameters published below.
   */
  readonly cloudFrontDomainName?: string;

  /**
   * Create the `newnotams.net` public hosted zone.
   *
   * Off by default because a zone costs $0.50/mo and nothing consumes it
   * before Phase 1. Once on, populated with records per `productOrigin` —
   * the zone is never created empty, unlike Phase 0's original design here:
   * an empty zone with no records is not independently useful, and
   * `productOrigin`'s default (`vercel`) is exactly what Stage D needs to
   * deploy first anyway (replicate before delegating).
   */
  readonly createProductZone?: boolean;

  /**
   * `newnotams.net` apex/www origin. Same meaning as `origin`, independent
   * of it — the two domains cut over on their own schedules (ADR-0006:
   * "separate identity so it can be spun out cleanly"). Defaults to
   * `vercel`: the live state, read directly against
   * `ns1/ns2.vercel-dns.com` (Phase 1 action plan §0), not GoDaddy — the
   * registrar is NameCheap, but DNS hosting is at Vercel today.
   */
  readonly productOrigin?: OriginMode;

  /**
   * CloudFront distribution domain name for `newnotams.net`
   * (`NewNotamsStack`'s `OpenNextSite`). Required when `productOrigin` is
   * `cloudfront`. Same reasoning as `cloudFrontDomainName` — passed
   * explicitly, never via a CloudFormation export, across the ADR-0004
   * seam.
   */
  readonly productCloudFrontDomainName?: string;

  /**
   * Reuse an already-ISSUED certificate ARN instead of creating a new
   * `acm.Certificate` resource for `newnotams.net`.
   *
   * Exists for exactly one real scenario, not speculative: `ProductZone`
   * was deleted on 2026-10-16 by a seven-day-stale queued CI run executing
   * against an outdated checkout (see the incident note in this repo's
   * history for the full account) — the zone and its records were
   * destroyed, but the certificate CloudFormation tried to delete
   * alongside them failed over and over with "Certificate ... is in use"
   * (it was still attached to `NewNotamsStack`'s live CloudFront
   * distribution) and survives, `ISSUED`, completely undamaged. Recreating
   * `ProductZone` without this prop would mint a *second* certificate and
   * force a fresh DNS validation wait for a domain that is, apart from
   * this zone, already fully cut over and serving real traffic — pure
   * downtime-extending busywork for a resource that already exists and
   * already works. `NewNotamsStack` reads the certificate ARN from SSM
   * (`ssmPaths.certificateArn`), decoupled from this stack entirely (no
   * CloudFormation export, ADR-0004) — so writing the same, still-valid
   * ARN back to that parameter is the complete fix on the certificate
   * side; nothing downstream needs to change at all.
   */
  readonly existingProductCertificateArn?: string;

  /**
   * VPC ID to associate the `internal.josephkan.ca` private hosted zone with.
   *
   * A private hosted zone cannot exist without a VPC, and there is no VPC until
   * Phase 1. Omitting this omits the zone. See the README for the Tailscale
   * Split DNS requirement that comes with it.
   */
  readonly internalZoneVpcId?: string;

  /**
   * VPC ID to associate the `receipts.josephkan.ca` private hosted zone
   * with. A separate flag from `internalZoneVpcId`, even though both read
   * the same shared `NetworkStack` VPC ID today: `receipts` exists for one
   * specific app (`pilot-receipts-platform`'s gate server) and should be
   * creatable or removable independently of the general-purpose
   * `internal` zone, not forced to track it.
   *
   * See `domains.receipts`'s own doc comment for why this is a *separate*
   * zone from `internal.josephkan.ca` rather than a record under it — it
   * needs a real, publicly-trusted TLS certificate, which a zone that
   * never resolves publicly cannot get.
   */
  readonly receiptsZoneVpcId?: string;

  /**
   * VPC ID to associate the `pilot-quiz.josephkan.ca` private hosted zone
   * with. A separate flag from `receiptsZoneVpcId`, same reasoning as that
   * prop's own doc comment: `pilot-quiz-platform` is a different app/repo
   * and should be creatable or removable independently.
   */
  readonly pilotQuizZoneVpcId?: string;

  /**
   * VPC ID to associate the `vton.josephkan.ca` private hosted zone with.
   * A separate flag from the others above, same reasoning: `applications/
   * vton` is a different app and should be creatable or removable
   * independently.
   */
  readonly vtonZoneVpcId?: string;
}

export class DnsStack extends Stack {
  readonly platformZone: route53.PublicHostedZone;
  readonly productZone?: route53.PublicHostedZone;
  readonly internalZone?: route53.PrivateHostedZone;
  readonly receiptsZone?: route53.PrivateHostedZone;
  readonly pilotQuizZone?: route53.PrivateHostedZone;
  readonly vtonZone?: route53.PrivateHostedZone;
  readonly certificate: acm.Certificate;
  readonly productCertificate?: acm.ICertificate;

  constructor(scope: Construct, id: string, props: DnsStackProps = {}) {
    super(scope, id, props);

    const origin = props.origin ?? "vercel";

    this.platformZone = new route53.PublicHostedZone(this, "PlatformZone", {
      zoneName: domains.platform,
      comment: `Platform + personal domain (ADR-0006). Origin mode: ${origin}.`,
    });

    if (origin === "vercel") {
      this.addVercelRecords();
    } else {
      this.addCloudFrontRecords(this.requireCloudFrontDomainName(props));
    }

    this.addDmarcRecord();

    // us-east-1 is not a preference here, it is an AWS constraint: CloudFront
    // will only attach a certificate from us-east-1, whatever region anything
    // else runs in. The primary region happens to be us-east-1 today, which is
    // why no cross-region construct is needed — but if PRIMARY_REGION ever
    // changes, this stack must be split so the certificate stays here rather
    // than silently following the new primary region and failing to attach.
    if (props.env?.region !== undefined && props.env.region !== CLOUDFRONT_CERT_REGION) {
      throw new Error(
        `DnsStack must be deployed to ${CLOUDFRONT_CERT_REGION} because CloudFront ` +
          `only accepts ACM certificates from that region, got ${props.env.region}. ` +
          "If the primary region changes, keep this stack (or at least the certificate) " +
          "in us-east-1.",
      );
    }

    this.certificate = new acm.Certificate(this, "PlatformCertificate", {
      domainName: domains.platform,
      subjectAlternativeNames: [`*.${domains.platform}`],
      // Route53 holds the zone, so CDK writes the validation CNAMEs itself.
      validation: acm.CertificateValidation.fromDns(this.platformZone),
    });

    this.publishZoneParameters("PlatformZone", domains.platform, this.platformZone);
    new ssm.StringParameter(this, "PlatformCertificateArnParameter", {
      parameterName: ssmPaths.certificateArn(domains.platform),
      stringValue: this.certificate.certificateArn,
      description: `ACM certificate for ${domains.platform} and *.${domains.platform}.`,
    });

    if (props.createProductZone) {
      const productOrigin = props.productOrigin ?? "vercel";

      this.productZone = new route53.PublicHostedZone(this, "ProductZone", {
        zoneName: domains.product,
        comment: `${domains.product} — product domain (ADR-0006). Origin mode: ${productOrigin}.`,
      });

      // The CAA record exists in both modes: pre-cutover it is the only
      // record in the zone, and post-cutover it is what lets ACM renew once
      // Route53 is authoritative. See addProductPreCutoverRecords.
      this.addProductPreCutoverRecords();

      if (productOrigin === "cloudfront") {
        this.addProductCloudFrontRecords(this.requireProductCloudFrontDomainName(props));
      }

      this.publishZoneParameters("ProductZone", domains.product, this.productZone);

      // `fromDns()` with NO hosted zone argument, deliberately — not
      // `fromDns(this.productZone)`.
      //
      // Passing the zone makes CDK write the validation CNAME into Route53,
      // which cannot validate before the cutover: the registry still
      // delegates `newnotams.net` to Vercel, so nothing resolves anything
      // from this zone yet. CloudFormation would then sit in
      // `CREATE_IN_PROGRESS` for up to 72h waiting on a record the world
      // cannot see — which is exactly what happened on the first attempt
      // (Phase 1 action plan §4).
      //
      // ACM's own documentation is explicit that the validation CNAME is a
      // plain record to be added at whichever provider is authoritative, so
      // it goes into Vercel's zone via `vercel dns add` while Vercel still
      // serves the domain. The certificate reaches ISSUED before any
      // nameserver change, which is what lets CloudFront be fully verified
      // before the cutover rather than after it.
      //
      // Consequence to be aware of: this deploy will NOT block on
      // validation, so the stack completes with the certificate still
      // PENDING_VALIDATION. Add the CNAME, then confirm ISSUED out of band
      // before deploying anything that attaches it.
      //
      // `existingProductCertificateArn` short-circuits all of the above: see
      // that prop's own doc comment for the real incident that made this
      // necessary. `fromCertificateArn` returns a reference CloudFormation
      // does not manage or own — recreating this zone will never again
      // attempt to delete a certificate that some other stack still has
      // attached, however `createProductZone` is toggled in the future.
      this.productCertificate = props.existingProductCertificateArn
        ? acm.Certificate.fromCertificateArn(
            this,
            "ProductCertificate",
            props.existingProductCertificateArn,
          )
        : new acm.Certificate(this, "ProductCertificate", {
            domainName: domains.product,
            subjectAlternativeNames: [`www.${domains.product}`],
            validation: acm.CertificateValidation.fromDns(),
          });
      new ssm.StringParameter(this, "ProductCertificateArnParameter", {
        parameterName: ssmPaths.certificateArn(domains.product),
        stringValue: this.productCertificate.certificateArn,
        description: `ACM certificate for ${domains.product} and www.${domains.product}.`,
      });

      new CfnOutput(this, "ProductCertificateArn", {
        value: this.productCertificate.certificateArn,
        description:
          "Read its DomainValidationOptions with `aws acm describe-certificate` and add the " +
          "CNAMEs to Vercel's zone with `vercel dns add` (action plan §4, D2).",
      });
      new CfnOutput(this, "ProductZoneNameServers", {
        value: Fn.join(",", this.productZone.hostedZoneNameServers ?? []),
        description:
          "Set these four as the nameservers at NameCheap — but only at the D4 cutover, " +
          "after CloudFront is verified on its own URL.",
      });
      new CfnOutput(this, "ProductOriginMode", {
        value: productOrigin,
        description: "Where the newnotams.net apex points. Flipping to cloudfront is the D5 cutover.",
      });
    }

    if (props.internalZoneVpcId) {
      this.internalZone = new route53.PrivateHostedZone(this, "InternalZone", {
        zoneName: domains.internal,
        // Imported by ID only. A private zone association reads nothing but
        // the VPC ID and region, and importing by attributes avoids a context
        // lookup that would require live credentials to synthesize. The AZ
        // list is unused here but must be non-empty, since fromVpcAttributes
        // validates subnet counts against it.
        vpc: ec2.Vpc.fromVpcAttributes(this, "InternalZoneVpc", {
          vpcId: props.internalZoneVpcId,
          availabilityZones: [`${this.region}a`],
        }),
        comment: `${domains.internal} — Tailscale-only, NXDOMAIN publicly (ADR-0006).`,
      });
      this.publishZoneParameters("InternalZone", domains.internal, this.internalZone);
    }

    if (props.receiptsZoneVpcId) {
      // A private hosted zone scoped to exactly this subdomain, not a
      // record inside `internalZone` — see `domains.receipts`'s own doc
      // comment for why: this name needs a real, publicly-trusted TLS
      // certificate, which requires its *public* DNS to resolve the
      // Let's Encrypt DNS-01 challenge (a TXT record under
      // `_acme-challenge.receipts.josephkan.ca`, written directly into
      // `platformZone` by Caddy on the gate server, using an IAM policy
      // granted from `pilot-receipts-platform`'s own stack — see that
      // repo for why the grant lives there, not here: this stack does
      // not own that role, same ADR-0004 cross-repo discipline as every
      // other seam in this project).
      //
      // `platformZone` itself gets no A/AAAA record for `receipts` at
      // all — the public internet still gets NXDOMAIN for the app
      // itself, same as `internal.josephkan.ca`'s own pattern, even
      // though the certificate's challenge record briefly exists
      // publicly during each renewal.
      this.receiptsZone = new route53.PrivateHostedZone(this, "ReceiptsZone", {
        zoneName: domains.receipts,
        vpc: ec2.Vpc.fromVpcAttributes(this, "ReceiptsZoneVpc", {
          vpcId: props.receiptsZoneVpcId,
          availabilityZones: [`${this.region}a`],
        }),
        comment: `${domains.receipts} — Tailscale-only app, NXDOMAIN publicly (real cert via DNS-01).`,
      });
      this.publishZoneParameters("ReceiptsZone", domains.receipts, this.receiptsZone);
    }

    if (props.pilotQuizZoneVpcId) {
      // Same pattern as receiptsZone above, for a different app/repo
      // (pilot-quiz-platform) — see domains.pilotQuiz's own doc comment.
      this.pilotQuizZone = new route53.PrivateHostedZone(this, "PilotQuizZone", {
        zoneName: domains.pilotQuiz,
        vpc: ec2.Vpc.fromVpcAttributes(this, "PilotQuizZoneVpc", {
          vpcId: props.pilotQuizZoneVpcId,
          availabilityZones: [`${this.region}a`],
        }),
        comment: `${domains.pilotQuiz} — Tailscale-only app, NXDOMAIN publicly (real cert via DNS-01).`,
      });
      this.publishZoneParameters("PilotQuizZone", domains.pilotQuiz, this.pilotQuizZone);
    }

    if (props.vtonZoneVpcId) {
      // Same pattern as receiptsZone/pilotQuizZone above, for
      // applications/vton — see domains.vton's own doc comment.
      this.vtonZone = new route53.PrivateHostedZone(this, "VtonZone", {
        zoneName: domains.vton,
        vpc: ec2.Vpc.fromVpcAttributes(this, "VtonZoneVpc", {
          vpcId: props.vtonZoneVpcId,
          availabilityZones: [`${this.region}a`],
        }),
        comment: `${domains.vton} — Tailscale-only app, NXDOMAIN publicly (real cert via DNS-01).`,
      });
      this.publishZoneParameters("VtonZone", domains.vton, this.vtonZone);
    }

    applyPlatformTags(this, {
      app: "platform-dns",
      env: "prod",
      owner: DEFAULT_OWNER,
    });

    new CfnOutput(this, "PlatformZoneNameServers", {
      value: Fn.join(",", this.platformZone.hostedZoneNameServers ?? []),
      description:
        "Set these four as the nameservers at GoDaddy — but only after Stage D2 verification passes.",
    });
    new CfnOutput(this, "PlatformZoneId", { value: this.platformZone.hostedZoneId });
    new CfnOutput(this, "OriginMode", {
      value: origin,
      description: "Where the apex points. Flipping this to cloudfront is the Stage G1 cutover.",
    });
  }

  /**
   * The live GoDaddy records, replicated exactly (Stage D1).
   *
   * These values must match what GoDaddy serves today. If they drift, the
   * nameserver switch in D3 stops being a no-op and takes the site down.
   */
  private addVercelRecords(): void {
    new route53.ARecord(this, "ApexVercelRecord", {
      zone: this.platformZone,
      target: route53.RecordTarget.fromIpAddresses(vercelRecords.apexIpv4),
      ttl: RECORD_TTL,
      comment: "Vercel apex. Replicated from GoDaddy so delegation is a no-op.",
    });

    new route53.CnameRecord(this, "WwwVercelRecord", {
      zone: this.platformZone,
      recordName: "www",
      domainName: vercelRecords.wwwCname,
      ttl: RECORD_TTL,
      comment: "Vercel www. Replicated from GoDaddy so delegation is a no-op.",
    });
  }

  /**
   * The apex cutover (Stage G1).
   *
   * ALIAS, not CNAME. DNS forbids a CNAME at a zone apex because the apex must
   * hold SOA and NS records, and CloudFront publishes a hostname rather than a
   * stable IP. `www` uses an ALIAS too for symmetry; ALIAS queries are free.
   */
  private addCloudFrontRecords(cloudFrontDomainName: string): void {
    const target = route53.RecordTarget.fromAlias({
      bind: () => ({
        hostedZoneId: CloudFrontTarget.getHostedZoneId(this),
        dnsName: cloudFrontDomainName,
      }),
    });

    // No ttl: alias records take their TTL from the target and reject one.
    new route53.ARecord(this, "ApexCloudFrontRecord", {
      zone: this.platformZone,
      target,
      comment: "Apex ALIAS to CloudFront. Revert to origin=vercel to roll back.",
    });

    new route53.ARecord(this, "WwwCloudFrontRecord", {
      zone: this.platformZone,
      recordName: "www",
      target,
      comment: "www ALIAS to the same distribution.",
    });
  }

  /**
   * Pre-cutover state for `newnotams.net`: **no apex or `www` records at all.**
   *
   * This is deliberately NOT the mirror of `addVercelRecords` above, because
   * `newnotams.net` is not the same shape as `josephkan.ca` was.
   * `vercel dns ls newnotams.net` shows its real zone contents are `ALIAS`
   * records to Vercel hostnames (`55ac134bd5db1713.vercel-dns-017.com`,
   * `cname.vercel-dns-017.com`), not A records — every IP visible by querying
   * a resolver is Vercel flattening those ALIASes at request time, which is
   * why repeated queries return a rotating pool and why no stable value is
   * copyable. A first attempt replicating a 2-IP snapshot was deployed, found
   * wrong, and rolled back (Phase 1 action plan §4).
   *
   * Nothing queries this zone until the NameCheap nameserver switch — the
   * registry still delegates `newnotams.net` to `ns1/ns2.vercel-dns.com`, so
   * the zone's contents are irrelevant to live traffic until the instant they
   * become authoritative. Records are therefore written only at the cutover
   * (`productOrigin=cloudfront`), and the records written then point at
   * CloudFront, never at Vercel.
   *
   * The CAA record is the exception, and the reason this method is not empty:
   * it must exist in the zone before the cutover so ACM can still issue
   * renewals once Route53 is authoritative. (For the *initial* issuance, the
   * equivalent CAA record and the validation CNAME both go in Vercel's zone
   * via `vercel dns add`, since Vercel is authoritative at that point — see
   * the action plan's D1/D2.)
   */
  private addProductPreCutoverRecords(): void {
    new route53.CaaRecord(this, "ProductAcmCaaRecord", {
      zone: this.productZone!,
      values: ACM_CAA_VALUES.map((value) => ({
        flag: 0,
        tag: route53.CaaTag.ISSUE,
        value,
      })),
      ttl: RECORD_TTL,
      comment:
        "Permits ACM to issue for this domain. Without it ACM is blocked by the " +
        "pki.goog/sectigo.com/letsencrypt.org CAA records this zone inherits.",
    });
  }

  /**
   * The `newnotams.net` apex cutover (Stage D5). Both existing records are
   * already type `A` (not a CNAME, unlike `josephkan.ca`'s `www`), so this
   * is an A-to-ALIAS transition on both — the CNAME/A coexistence failure
   * that bit Phase 0's apex cutover (`infrastructure/dns/README.md`'s
   * "Known failure mode" note) does not apply here. Confirmed by this
   * reasoning, not re-verified operationally until D5 actually runs.
   */
  private addProductCloudFrontRecords(cloudFrontDomainName: string): void {
    const target = route53.RecordTarget.fromAlias({
      bind: () => ({
        hostedZoneId: CloudFrontTarget.getHostedZoneId(this),
        dnsName: cloudFrontDomainName,
      }),
    });

    new route53.ARecord(this, "ProductApexCloudFrontRecord", {
      zone: this.productZone!,
      target,
      comment: "Apex ALIAS to CloudFront. Revert to productOrigin=vercel to roll back.",
    });

    new route53.ARecord(this, "ProductWwwCloudFrontRecord", {
      zone: this.productZone!,
      recordName: "www",
      target,
      comment: "www ALIAS to the same distribution.",
    });
  }

  /**
   * No mail is sent from this domain, which is precisely why the domain should
   * be unspoofable: `p=reject` costs nothing and closes the gap.
   *
   * Deliberately no SPF and no MX. None exist today, and publishing either
   * without a mail provider behind it would be worse than publishing nothing.
   */
  private addDmarcRecord(): void {
    new route53.TxtRecord(this, "DmarcRecord", {
      zone: this.platformZone,
      recordName: "_dmarc",
      values: ["v=DMARC1; p=reject;"],
      ttl: RECORD_TTL,
      comment: "No mail is sent from this domain, so nothing can legitimately pass DMARC.",
    });
  }

  /**
   * SSM is the contract between this stack and application stacks (ADR-0004).
   * Application stacks read these with `StringParameter.valueFromLookup`; a
   * CloudFormation export would make this stack undeletable and force lockstep
   * deploys across the platform/application seam.
   */
  private publishZoneParameters(
    idPrefix: string,
    domain: string,
    zone: route53.IHostedZone,
  ): void {
    new ssm.StringParameter(this, `${idPrefix}IdParameter`, {
      parameterName: ssmPaths.hostedZoneId(domain),
      stringValue: zone.hostedZoneId,
      description: `Route53 hosted zone ID for ${domain}.`,
    });
    new ssm.StringParameter(this, `${idPrefix}NameParameter`, {
      parameterName: ssmPaths.hostedZoneName(domain),
      stringValue: zone.zoneName,
      description: `Route53 hosted zone name for ${domain}.`,
    });
  }

  private requireCloudFrontDomainName(props: DnsStackProps): string {
    const fromContext = this.node.tryGetContext("cloudFrontDomainName");
    const value = props.cloudFrontDomainName ?? (typeof fromContext === "string" ? fromContext : undefined);
    if (!value) {
      throw new Error(
        "origin=cloudfront requires cloudFrontDomainName (the dxxxx.cloudfront.net domain " +
          "of the personal-site distribution). Pass it as a prop or with " +
          "-c cloudFrontDomainName=dxxxx.cloudfront.net. It is not read from a " +
          "CloudFormation export, by design (ADR-0004).",
      );
    }
    return value;
  }

  private requireProductCloudFrontDomainName(props: DnsStackProps): string {
    const fromContext = this.node.tryGetContext("productCloudFrontDomainName");
    const value =
      props.productCloudFrontDomainName ?? (typeof fromContext === "string" ? fromContext : undefined);
    if (!value) {
      throw new Error(
        "productOrigin=cloudfront requires productCloudFrontDomainName (the " +
          "dxxxx.cloudfront.net domain of NewNotamsStack's distribution). Pass it as a " +
          "prop or with -c productCloudFrontDomainName=dxxxx.cloudfront.net. It is not " +
          "read from a CloudFormation export, by design (ADR-0004).",
      );
    }
    return value;
  }
}
