export interface ActionInputContract {
  description: string;
  required: boolean;
  default?: string;
}

export interface ActionOutputContract {
  description: string;
}

export interface GCPSpecDiscoveryActionContract {
  name: string;
  description: string;
  inputs: Record<string, ActionInputContract>;
  outputs: Record<string, ActionOutputContract>;
}

export type ActionMode = 'resolve-one' | 'discover-many';

export type ResolutionStatus = 'resolved' | 'unresolved';

export type ProviderType =
  | 'api-gateway'
  | 'cloud-endpoints'
  | 'apigee'
  | 'api-hub'
  | 'apigee-registry'
  | 'app-integration'
  | 'connectors-custom'
  | 'apigee-portal'
  | 'agent-engines'
  | 'dialogflow-tools'
  | 'vertex-extensions'
  | 'ces-toolsets'
  | 'iac-local';

/** Runtime provider registration order. Live coverage matrix tests must match. */
export const RETAINED_PROVIDER_ORDER = [
  'api-gateway',
  'cloud-endpoints',
  'apigee',
  'api-hub',
  'apigee-registry',
  'app-integration',
  'connectors-custom',
  'apigee-portal',
  'vertex-extensions',
  'dialogflow-tools',
  'ces-toolsets',
  'iac-local'
] as const satisfies readonly ProviderType[];

export type SourceType =
  | 'repo-spec'
  | 'api-gateway-config'
  | 'cloud-endpoints-config'
  | 'apigee-proxy'
  | 'apigee-archive-deployment'
  | 'api-hub-spec'
  | 'api-hub-boosted-spec'
  | 'api-hub-gateway-openapi-spec'
  | 'apigee-registry-spec'
  | 'app-integration-trigger'
  | 'connectors-custom-spec'
  | 'apigee-portal-doc' | 'vertex-extension-manifest' | 'agent-engine-generated-spec' | 'dialogflow-tool-schema' | 'ces-tool-schema' | 'ces-toolset-schema'
  | 'iac-embedded'
  | 'manual-review'
  | 'discover-many';

/**
 * Provenance of a discovered OpenAPI (or non-OpenAPI) candidate.
 * Only `stored-authoritative` and `google-generated` may auto-resolve/export.
 */
export type SourceAuthority =
  | 'stored-authoritative'
  | 'google-generated'
  | 'local-derived'
  | 'metadata-only'
  | 'unsupported-format';

/**
 * Stable native specification format names used by repository and API Hub
 * providers. Serialization is part of the name for YAML/JSON families so
 * artifact writers can preserve native bytes without re-detecting.
 */
export type SpecFormat =
  | 'openapi-yaml'
  | 'openapi-json'
  | 'asyncapi-yaml'
  | 'asyncapi-json'
  | 'graphql-sdl'
  | 'graphql-introspection-json'
  | 'protobuf'
  | 'wsdl'
  | 'mcp-json';

/** Authorities that may set supported=true and participate in automatic resolution/export. */
export function isResolvableAuthority(authority: SourceAuthority): boolean {
  return authority === 'stored-authoritative' || authority === 'google-generated';
}

/** Lower rank sorts first when confidence is otherwise tied (stored beats google-generated). */
export function authorityRank(authority: SourceAuthority): number {
  switch (authority) {
    case 'stored-authoritative':
      return 0;
    case 'google-generated':
      return 1;
    case 'local-derived':
      return 2;
    case 'metadata-only':
      return 3;
    case 'unsupported-format':
      return 4;
  }
}

export type ProviderProbeStatus = 'available' | 'skipped:iam' | 'skipped:error';

export type NarrowingTier =
  | 'iac-fingerprint'
  | 'project-correlation'
  | 'label-prefilter'
  | 'naming-heuristic';

export interface ProviderProbeResult {
  provider: ProviderType;
  status: ProviderProbeStatus;
  evidence?: string;
}

export interface AmbiguousCandidateView {
  rank: number;
  serviceName: string;
  resourceId: string;
  apiId?: string;
  providerType: ProviderType;
  authority: SourceAuthority;
  confidence: number;
  supported: boolean;
  evidence: string[];
}

export interface NarrowingMetadata {
  tier: NarrowingTier;
  mode: 'select' | 'narrow';
  droppedCount: number; // demoted count; no candidate is deleted here
}

export interface ResolutionResult {
  status: ResolutionStatus;
  sourceType: SourceType;
  serviceName: string;
  confidence: number;
  authority?: SourceAuthority;
  specPath?: string;
  /** Optional R2 inventory JSON; empty/absent for single-file and unresolved results. */
  specFilesJson?: string;
  apiId?: string;
  providerType?: ProviderType;
  specFormat?: SpecFormat;
  derivedOpenApiPath?: string;
  derivedOpenApiVersion?: '3.0.3' | '3.1.0';
  derivedOpenApiCompleteness?: 'full' | 'partial';
  derivedOpenApiFormat?: 'openapi-json';
  derivedOpenApiEvidence?: string[];
  narrowing?: NarrowingMetadata;
  providerProbes?: ProviderProbeResult[];
  rankedCandidates?: AmbiguousCandidateView[];
  evidence: string[];
}

export interface DiscoveredService {
  serviceName: string;
  specPath: string;
  apiId?: string;
  providerType: ProviderType;
  authority: SourceAuthority;
  specFormat: SpecFormat;
  derivedOpenApiPath?: string;
  derivedOpenApiVersion?: '3.0.3' | '3.1.0';
  derivedOpenApiCompleteness?: 'full' | 'partial';
  derivedOpenApiFormat?: 'openapi-json';
  derivedOpenApiEvidence?: string[];
}

export interface ExportSummary {
  attempted: number;
  exported: number;
  failed: number;
  skipped: number;
}

export const actionContract: GCPSpecDiscoveryActionContract = {
  name: 'Postman Enterprise Automation: GCP Spec Discovery',
  description:
    'Discover GCP-hosted API specs and expose a spec path for Postman onboarding. Part of the Postman Enterprise Automation Suite.',
  inputs: {
    mode: {
      description: 'Discovery mode: resolve-one selects the single best service for this repository; discover-many exports every exportable candidate.',
      required: false,
      default: 'resolve-one'
    },
    'project-id': {
      description: 'Google Cloud project ID used as the exact discovery and credential preflight scope.',
      required: true
    },
    location: {
      description: 'Google Cloud API Gateway location. v1 supports global.',
      required: false,
      default: 'global'
    },
    'api-id': {
      description: 'Optional full API Gateway config, Cloud Endpoints config, Apigee proxy revision, Apigee archive deployment, API Hub spec, legacy Apigee Registry spec, Apigee portal apidoc, Vertex extension, Dialogflow tool, or CES tool/toolset resource name. Use this to bypass broader project discovery.',
      required: false,
      default: ''
    },
    'repo-slug': {
      description: 'Repository slug (owner/name) used for repository-association matching against postman-repo resource labels. Defaults to the CI-detected repository (GITHUB_REPOSITORY).',
      required: false,
      default: ''
    },
    'expected-service-name': {
      description: 'Optional expected service name used as a ranking hint and as the reported service name when resolution stays manual-review.',
      required: false,
      default: ''
    },
    'expected-api-ids-json': {
      description: 'Optional JSON array of full resource names that this repository expects to own; exact matches rank highest during resolution.',
      required: false,
      default: '[]'
    },
    'service-mapping-json': {
      description: 'Optional JSON object mapping resource names to service names, used to name exported specs for label-incapable providers.',
      required: false,
      default: '{}'
    },
    'output-dir': {
      description: 'Directory under the repository root where generated specs are written.',
      required: false,
      default: 'discovered-specs'
    },
    'postman-api-key': {
      description: 'Optional service-account PMAK used to mint or re-mint a postman-access-token for telemetry enrichment (account_type). Not used for any GCP or Postman asset operation.',
      required: false,
      default: ''
    },
    'postman-access-token': {
      description: 'Optional Postman service-account access token, used only to enrich anonymous telemetry with the session account_type. When omitted, postman-api-key alone can mint one for the same purpose. Not used for any GCP or Postman asset operation.',
      required: false,
      default: ''
    },
    'postman-region': {
      description: 'Optional Postman cloud region (us or eu) used for telemetry credential calls. Defaults to us.',
      required: false,
      default: 'us'
    }
  },
  outputs: {
    'resolution-json': {
      description: 'JSON resolution result describing status, source type, confidence, and evidence.'
    },
    'resolution-status': {
      description: 'Resolution status: resolved or unresolved.'
    },
    'source-type': {
      description: 'Resolved source type: repo-spec, api-gateway-config, cloud-endpoints-config, apigee-proxy, apigee-archive-deployment, api-hub-spec, api-hub-boosted-spec, api-hub-gateway-openapi-spec, apigee-registry-spec, app-integration-trigger, connectors-custom-spec, apigee-portal-doc, vertex-extension-manifest, dialogflow-tool-schema, ces-tool-schema, ces-toolset-schema, iac-embedded, manual-review, or discover-many.'
    },
    'mapping-confidence': {
      description: 'Numeric confidence score for the selected service candidate.'
    },
    'spec-path': {
      description: 'Path to the resolved or generated specification when available.'
    },
    'spec-files-json': {
      description:
        'Optional JSON inventory of the authoritative multi-file definition set (schemaVersion 1). Empty for single-file, unresolved, and discover-many results.'
    },
    'api-id': {
      description: 'Full resource name of the exported cloud source (API Gateway config, Cloud Endpoints config, Apigee proxy revision, Apigee archive deployment, API Hub spec, legacy Apigee Registry spec, Apigee portal apidoc, Vertex extension, Dialogflow tool, or CES tool/toolset); empty for repo, generated, or IaC-local resolutions.'
    },
    'service-name': {
      description: 'Resolved service name.'
    },
    'services-json': {
      description: 'discover-many output: JSON array of exported services.'
    },
    'service-count': {
      description: 'discover-many output: number of exported services.'
    },
    'export-summary-json': {
      description: 'JSON summary of attempted, exported, failed, and skipped candidates.'
    },
    'candidates-json': {
      description: 'Ranked ambiguous candidates as JSON when resolution is unresolved with at least two candidates; empty otherwise.'
    },
    'provider-type': {
      description: 'Provider that produced the resolved spec: api-gateway, cloud-endpoints, apigee, api-hub, apigee-registry, app-integration, connectors-custom, apigee-portal, vertex-extensions, dialogflow-tools, ces-toolsets, or iac-local.'
    },
    'spec-format': {
      description:
        'Format of the resolved spec: openapi-yaml, openapi-json, asyncapi-yaml, asyncapi-json, graphql-sdl, graphql-introspection-json, protobuf, wsdl, or mcp-json.'
    },
    'contract-origin': {
      description: 'Compatibility output; always empty in v1.'
    },
    'contract-metadata-path': {
      description: 'Compatibility output; always empty in v1.'
    },
    'variant-count': {
      description: 'Compatibility output; always empty in v1.'
    },
    'derived-openapi-path': {
      description: 'Path to the derived OpenAPI 3.x document when the source was not already OpenAPI 3.x.'
    },
    'derived-openapi-version': {
      description: 'OpenAPI version of the derived document: 3.0.3 or 3.1.0.'
    },
    'derived-openapi-completeness': {
      description: 'Whether the derived OpenAPI document is full or partial.'
    },
    'derived-openapi-format': {
      description: 'Serialization format of the derived OpenAPI document: openapi-json.'
    },
    'derived-openapi-evidence-json': {
      description: 'JSON array of evidence strings describing how the derived OpenAPI document was produced.'
    },
    'narrowing-strategy': {
      description: 'Narrowing tier that produced the candidate ordering: iac-fingerprint, project-correlation, label-prefilter, naming-heuristic, or none.'
    }
  }
};

export const contractInputNames: string[] = Object.keys(actionContract.inputs);

export const contractOutputNames: string[] = Object.keys(actionContract.outputs);
