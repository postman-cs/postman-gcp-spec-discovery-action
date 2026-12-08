import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  actionContract,
  isResolvableAuthority,
  RETAINED_PROVIDER_ORDER,
  type ActionMode,
  type DiscoveredService,
  type ExportSummary,
  type ProviderType,
  type ProviderProbeResult,
  type ResolutionResult,
  type SpecFormat
} from './contracts.js';

export { RETAINED_PROVIDER_ORDER };
import type { GcpDiscoveryClient } from './lib/gcp/clients.js';
import { sanitizeLogMessage } from './lib/logging/sanitize.js';
import { detectRepoContext, type RepoContext } from './lib/repo/context.js';
import { findExistingRepoSpecTyped } from './lib/repo/specs.js';
import { collectRepoSignals, type RepoSignals } from './lib/repo/signals.js';
import { scanGCPIac, type IacScanResult } from './lib/repo/gcp-iac-scanner.js';
import { chooseSource } from './lib/resolve/source-selector.js';
import {
  rankServiceCandidates,
  resolveServiceCandidate,
  toAmbiguousViews,
  type GCPCandidateInput,
  type RankedServiceCandidate
} from './lib/resolve/service-resolver.js';
import { canonicalRepoLabelValue, runNarrowingPipeline, type NarrowingCandidate, type NarrowingResult } from './lib/resolve/narrowing-pipeline.js';
import {
  buildDefinitionFileInventory,
  serializeDefinitionFileInventory,
  stageAndSwapServiceDirectory
} from './lib/spec/definition-file-inventory.js';
import { deriveOpenApiDocument } from './lib/spec/oas-derivation.js';
import { ApiGatewayProvider, parseApiGatewayConfigName } from './lib/providers/api-gateway.js';
import { CloudEndpointsProvider, parseEndpointConfigName } from './lib/providers/cloud-endpoints.js';
import { ApigeeProvider, parseApigeeArchiveDeploymentName, parseApigeeRevisionName } from './lib/providers/apigee.js';
import { ApiHubProvider, parseApiHubAdditionalSpecName, parseApiHubSpecName } from './lib/providers/api-hub.js';
import { ApigeeRegistryProvider, parseApigeeRegistrySpecName } from './lib/providers/apigee-registry.js';
import { AppIntegrationProvider } from './lib/providers/app-integration.js';
import { ConnectorsCustomProvider } from './lib/providers/connectors-custom.js';
import { ApigeePortalProvider, parseApigeePortalApidocName } from './lib/providers/apigee-portal.js';
import { DialogflowToolsProvider, parseDialogflowToolName } from './lib/providers/dialogflow-tools.js';
import { VertexExtensionsProvider, parseVertexExtensionName } from './lib/providers/vertex-extensions.js';
import { CesToolsetsProvider } from './lib/providers/ces-toolsets.js';
import { IacLocalProvider } from './lib/providers/iac-local.js';
import { resolvePathWithinRoot } from './lib/utils/resolve-path-within-root.js';
import { resolveCandidateAuthority, type SpecCandidate, type SpecExportResult, type SpecProvider } from './lib/providers/types.js';

export interface InputReaderLike {
  getInput(name: string, options?: { required?: boolean }): string;
}

export interface ReporterLike {
  group<T>(name: string, fn: () => Promise<T>): Promise<T>;
  info(message: string): void;
  warning(message: string): void;
}

export interface ResolvedInputs {
  mode: ActionMode;
  projectId: string;
  location: 'global';
  apiId?: string;
  repoRoot: string;
  repoContext: RepoContext;
  expectedServiceName?: string;
  expectedApiIds: string[];
  apiFilter?: RegExp;
  serviceMapping: Record<string, string>;
  outputDir: string;
  maxCandidates: number;
  dryRun: boolean;
  preflightChecks: boolean;
  preflightPermissionProbe: boolean;
  requestTimeoutMs: number;
  maxAttempts: number;
}

export interface GCPDependencies {
  core: ReporterLike;
  client: GcpDiscoveryClient;
  writeSpecFile: (outputPath: string, content: string) => Promise<void>;
  providers?: SpecProvider[];
  /** Optional stable run id for stage/backup directory suffixes (tests). */
  stageRunId?: string;
  /** Optional test hook invoked before each staged owned-member write. */
  beforeStageWriteMember?: (index: number, relativePath: string) => void | Promise<void>;
}

export interface ExecutionResult {
  mode: ActionMode;
  discovered: DiscoveredService[];
  resolution?: ResolutionResult;
  exportSummary?: ExportSummary;
  outputs: Record<string, string>;
}

const DEFAULT_OUTPUT_DIR = 'discovered-specs';
const DEFAULT_REPO_ROOT = '.';
const MINIMUM_RESOLVED_CONFIDENCE = 40;

export function getInput(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const normalizedName = `INPUT_${name.replace(/-/g, '_').toUpperCase()}`;
  const runnerName = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  const normalizedRaw = env[normalizedName];
  const runnerRaw = runnerName === normalizedName ? undefined : env[runnerName];
  const hasNormalized = normalizedRaw !== undefined;
  const hasRunner = runnerRaw !== undefined;

  if (hasNormalized && hasRunner) {
    const normalizedValue = normalizeInputValue(normalizedRaw);
    const runnerValue = normalizeInputValue(runnerRaw);
    if (normalizedValue !== runnerValue) {
      throw new Error(
        `Conflicting values for ${name}: ${normalizedName} and ${runnerName} differ`
      );
    }
  }

  return normalizeInputValue(hasNormalized ? normalizedRaw : runnerRaw);
}

function normalizeInputValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function parseBoolean(input: string | undefined, inputName: string, fallback: boolean): boolean {
  if (!input) return fallback;
  const value = input.toLowerCase();
  if (['true', '1', 'yes', 'y', 'on'].includes(value)) return true;
  if (['false', '0', 'no', 'n', 'off'].includes(value)) return false;
  throw new Error(`${inputName} must be a boolean-like value, got: ${input}`);
}

function parseBoundedInteger(input: string | undefined, inputName: string, fallback: number, min: number, max: number): number {
  if (!input) return fallback;
  if (!/^\d+$/.test(input)) {
    throw new Error(`${inputName} must be a non-negative integer between ${min} and ${max}, got: ${input}`);
  }
  const value = Number(input);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${inputName} must be a non-negative integer between ${min} and ${max}, got: ${input}`);
  }
  return value;
}

function parseMode(input: string | undefined): ActionMode {
  const value = (input ?? '').trim().toLowerCase();
  if (!value) return 'resolve-one';
  if (value === 'resolve-one' || value === 'discover-many') return value;
  throw new Error(`mode must be resolve-one or discover-many, got: ${input}`);
}

function parseServiceMapping(raw: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON for service-mapping-json: ${detail}`, { cause: error });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('service-mapping-json must be a JSON object keyed by API id');
  }
  return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [k, String(v).trim()]));
}

function parseStringArrayJson(raw: string, inputName: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON for ${inputName}: ${detail}`, { cause: error });
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${inputName} must be a JSON array`);
  }
  return parsed.map((value) => String(value).trim()).filter((value) => value.length > 0);
}

export function resolveInputs(env: NodeJS.ProcessEnv = process.env): ResolvedInputs {
  const mode = parseMode(getInput('mode', env));
  const projectId = getInput('project-id', env);
  if (!projectId) throw new Error('project-id is required');
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) {
    throw new Error(`project-id must be a valid Google Cloud project ID, got: ${projectId}`);
  }
  const location = getInput('location', env) ?? 'global';
  if (location !== 'global') throw new Error(`location must be global in v1.0.0, got: ${location}`);
  const apiId = getInput('api-id', env);
  if (apiId) {
    const gateway = parseApiGatewayConfigName(apiId); // accepts optional #protobuf variant
    const endpoints = parseEndpointConfigName(apiId); // accepts optional #protobuf variant
    const apigee = parseApigeeRevisionName(apiId);
    const apigeeArchive = parseApigeeArchiveDeploymentName(apiId);
    const apiHub = parseApiHubSpecName(apiId);
    const apiHubAdditional = parseApiHubAdditionalSpecName(apiId);
    const apigeeRegistry = parseApigeeRegistrySpecName(apiId);
    const portal = parseApigeePortalApidocName(apiId);
    const dialogflow = parseDialogflowToolName(apiId);
    const vertex = parseVertexExtensionName(apiId);
    // Nested toolset tools (apps/{app}/toolsets/{toolset}/tools/{tool}) are first-class
    // CES candidates, so the explicit selector accepts them too.
    const ces = /^projects\/([^/]+)\/locations\/global\/apps\/[^/]+\/(?:tools\/[^/]+|toolsets\/[^/]+(?:\/tools\/[^/]+)?)$/.exec(apiId);
    if (!gateway && !endpoints && !apigee && !apigeeArchive && !apiHub && !apiHubAdditional && !apigeeRegistry && !portal && !dialogflow && !vertex && !ces) {
      throw new Error('api-id must be a full API Gateway config, Cloud Endpoints config, Apigee proxy revision, Apigee archive deployment, API Hub spec, API Hub additional spec variant, legacy Apigee Registry spec, Apigee portal apidoc, Vertex extension, Dialogflow tool, or CES tool/toolset resource name');
    }
    if (apiHub && apiHub.projectId !== projectId) {
      throw new Error('api-id must belong to the configured project-id API Hub instance');
    }
    if (apiHubAdditional && apiHubAdditional.projectId !== projectId) {
      throw new Error('api-id must belong to the configured project-id API Hub instance');
    }
    if (apigeeRegistry && apigeeRegistry.projectId !== projectId) {
      throw new Error('api-id must belong to the configured project-id Apigee Registry instance');
    }
    if (apigee && apigee.org !== projectId) throw new Error('api-id must belong to the configured project-id Apigee org');
    if (apigeeArchive && apigeeArchive.org !== projectId) throw new Error('api-id must belong to the configured project-id Apigee org');
    if (portal && portal.org !== projectId) throw new Error('api-id must belong to the configured project-id Apigee portal org');
    if (dialogflow && dialogflow.projectId !== projectId) throw new Error('api-id must belong to the configured project-id Dialogflow agent');
    if (vertex && vertex.projectId !== projectId) throw new Error('api-id must belong to the configured project-id Vertex extension registry');
    if (ces?.[1] !== undefined && ces[1] !== projectId) throw new Error('api-id CES resource must belong to the configured project-id');
    if (gateway && (gateway.projectId !== projectId || gateway.location !== location)) {
      throw new Error('api-id must belong to the configured project-id and global location');
    }
  }
  const repoRoot =
    getInput('repo-root', env) ??
    normalizeInputValue(env.GITHUB_WORKSPACE) ??
    normalizeInputValue(env.CI_PROJECT_DIR) ??
    normalizeInputValue(env.BITBUCKET_CLONE_DIR) ??
    normalizeInputValue(env.BUILD_SOURCESDIRECTORY) ??
    DEFAULT_REPO_ROOT;
  const expectedServiceName = getInput('expected-service-name', env);
  const expectedApiIdsRaw = getInput('expected-api-ids-json', env) ?? '[]';
  const apiFilterRaw = getInput('api-filter', env);
  const serviceMappingRaw = getInput('service-mapping-json', env) ?? '{}';
  const outputDir = getInput('output-dir', env) ?? DEFAULT_OUTPUT_DIR;
  const repoContext = detectRepoContext(
    {
      repoUrl: getInput('repo-url', env),
      repoSlug: getInput('repo-slug', env),
      gitProvider: getInput('git-provider', env),
      ref: getInput('ref', env),
      sha: getInput('sha', env)
    },
    env
  );

  let apiFilter: RegExp | undefined;
  if (apiFilterRaw) {
    try {
      apiFilter = new RegExp(apiFilterRaw);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid regex for api-filter: ${detail}`, { cause: error });
    }
  }

  const expectedApiIds = [apiId, ...parseStringArrayJson(expectedApiIdsRaw, 'expected-api-ids-json')].filter(
    (value): value is string => Boolean(value)
  );

  return {
    mode,
    projectId,
    location,
    apiId,
    repoRoot,
    repoContext,
    expectedServiceName,
    expectedApiIds: [...new Set(expectedApiIds)],
    apiFilter,
    serviceMapping: parseServiceMapping(serviceMappingRaw),
    outputDir,
    maxCandidates: parseBoundedInteger(getInput('max-candidates', env), 'max-candidates', 50, 1, 10000),
    dryRun: parseBoolean(getInput('dry-run', env), 'dry-run', false),
    preflightChecks: parseBoolean(getInput('preflight-checks', env), 'preflight-checks', true),
    preflightPermissionProbe: parseBoolean(getInput('preflight-permission-probe', env), 'preflight-permission-probe', true),
    requestTimeoutMs: parseBoundedInteger(getInput('request-timeout-ms', env), 'request-timeout-ms', 30000, 1, 300000),
    maxAttempts: parseBoundedInteger(getInput('max-attempts', env), 'max-attempts', 3, 1, 100)
  };
}

export function readActionInputs(inputReader: InputReaderLike): ResolvedInputs {
  return resolveInputs({
    ...process.env,
    INPUT_MODE: normalizeInputValue(inputReader.getInput('mode')) ?? actionContract.inputs.mode.default,
    INPUT_PROJECT_ID: normalizeInputValue(inputReader.getInput('project-id')),
    INPUT_LOCATION: normalizeInputValue(inputReader.getInput('location')) ?? actionContract.inputs.location.default,
    INPUT_API_ID: normalizeInputValue(inputReader.getInput('api-id')),
    INPUT_OUTPUT_DIR: normalizeInputValue(inputReader.getInput('output-dir')) ?? actionContract.inputs['output-dir'].default
  });
}

export async function defaultWriteSpecFile(outputPath: string, content: string): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, content, 'utf8');
}

function projectFolderName(projectName: string): string {
  const safe = projectName
    .trim()
    .replace(/[\\/]+/g, '-')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^\.+$/, 'service');
  return safe || 'service';
}

function resolveServiceName(candidate: SpecCandidate, serviceMapping: Record<string, string>): string {
  const tagProjectName = (candidate.tags['postman-project-name'] ?? '').trim();
  if (tagProjectName) return tagProjectName;
  const tagName = (candidate.tags.name ?? '').trim();
  if (tagName) return tagName;
  const shortId = candidate.id.split('/').pop() ?? candidate.id;
  const mapped = (serviceMapping[candidate.id] ?? serviceMapping[shortId] ?? '').trim();
  if (mapped) return mapped;
  return candidate.name;
}

function sourceTypeForProvider(
  provider: ProviderType,
  candidateSourceType?: import('./contracts.js').SourceType
): import('./contracts.js').SourceType {
  if (candidateSourceType) return candidateSourceType;
  if (provider === 'api-gateway') return 'api-gateway-config';
  if (provider === 'cloud-endpoints') return 'cloud-endpoints-config';
  if (provider === 'apigee') return 'apigee-proxy';
  if (provider === 'api-hub') return 'api-hub-spec';
  if (provider === 'apigee-registry') return 'apigee-registry-spec';
  if (provider === 'app-integration') return 'app-integration-trigger';
  if (provider === 'connectors-custom') return 'connectors-custom-spec';
  if (provider === 'apigee-portal') return 'apigee-portal-doc';
  if (provider === 'vertex-extensions') return 'vertex-extension-manifest';
  if (provider === 'agent-engines') return 'agent-engine-generated-spec';
  if (provider === 'dialogflow-tools') return 'dialogflow-tool-schema';
  if (provider === 'ces-toolsets') return 'ces-toolset-schema';
  return 'iac-embedded';
}

interface WrittenExport {
  specPath: string;
  specFormat: SpecFormat;
  /** Serialized R2 inventory for full multi-file exports; otherwise undefined/empty. */
  specFilesJson?: string;
  derived?: {
    path: string;
    version: '3.0.3' | '3.1.0';
    completeness: 'full' | 'partial';
    format: 'openapi-json';
    evidence: string[];
  };
}

function isFullMultiFileExport(exportResult: SpecExportResult): boolean {
  return (
    exportResult.completeness === 'full' &&
    Array.isArray(exportResult.artifacts) &&
    exportResult.artifacts.length > 1 &&
    typeof exportResult.rootPath === 'string' &&
    exportResult.rootPath.length > 0
  );
}

async function writeSpecExport(
  inputs: ResolvedInputs,
  serviceName: string,
  exportResult: SpecExportResult,
  dependencies: Pick<GCPDependencies, 'writeSpecFile' | 'stageRunId' | 'beforeStageWriteMember'>
): Promise<WrittenExport> {
  const folder = projectFolderName(serviceName);
  const outputDirPosix = inputs.outputDir.split(path.sep).join('/');
  const serviceDirRelative = path.posix.join(outputDirPosix, folder);
  const outputRoot = resolvePathWithinRoot(inputs.repoRoot, inputs.outputDir, 'output-dir');
  const serviceRoot = resolvePathWithinRoot(outputRoot, folder, 'output-dir');
  const writeSpecFile = dependencies.writeSpecFile;

  let relativeSpecPath: string;
  let specFilesJson: string | undefined;

  if (isFullMultiFileExport(exportResult)) {
    const artifacts = exportResult.artifacts!;
    const rootPath = exportResult.rootPath!;
    relativeSpecPath = path.posix.join(serviceDirRelative, rootPath);
    // Ensure root path resolves inside the service directory.
    resolvePathWithinRoot(serviceRoot, rootPath, 'output-dir');
    for (const artifact of artifacts) {
      resolvePathWithinRoot(
        serviceRoot,
        artifact.path,
        'output-dir'
      );
    }

    const inventory = buildDefinitionFileInventory({
      root: relativeSpecPath,
      format: exportResult.format,
      completeness: 'full',
      members: artifacts.map((artifact) => ({
        path: path.posix.join(serviceDirRelative, artifact.path),
        role: artifact.role,
        content: artifact.content
      }))
    });
    specFilesJson = serializeDefinitionFileInventory(inventory);

    if (!inputs.dryRun) {
      await stageAndSwapServiceDirectory({
        repoRoot: inputs.repoRoot,
        serviceDirRelative,
        members: artifacts.map((artifact) => ({
          relativePath: artifact.path,
          content: artifact.content
        })),
        runId: dependencies.stageRunId,
        beforeWriteMember: dependencies.beforeStageWriteMember
      });
    }
  } else {
    relativeSpecPath = path.posix.join(serviceDirRelative, exportResult.filename);
    const absoluteSpecPath = resolvePathWithinRoot(serviceRoot, exportResult.filename, 'output-dir');
    if (!inputs.dryRun) {
      await writeSpecFile(absoluteSpecPath, exportResult.content);
    }
  }

  const written: WrittenExport = {
    specPath: relativeSpecPath,
    specFormat: exportResult.format,
    specFilesJson
  };

  const derivation = deriveOpenApiDocument({ content: exportResult.content, format: exportResult.format, title: serviceName });
  if (derivation) {
    if (derivation.completeness === 'full' && exportResult.format === 'openapi-json') {
      // Already OpenAPI 3.x JSON: the exported file itself is the derived document.
      written.derived = {
        path: relativeSpecPath,
        version: derivation.version,
        completeness: 'full',
        format: 'openapi-json',
        evidence: derivation.evidence
      };
    } else {
      const derivedRelative = path.posix.join(serviceDirRelative, 'openapi.derived.json');
      const derivedAbsolute = resolvePathWithinRoot(serviceRoot, 'openapi.derived.json', 'output-dir');
      if (!inputs.dryRun) {
        await writeSpecFile(derivedAbsolute, derivation.content);
      }
      written.derived = {
        path: derivedRelative,
        version: derivation.version,
        completeness: derivation.completeness,
        format: 'openapi-json',
        evidence: derivation.evidence
      };
    }
  }
  return written;
}

function toCandidateInput(candidate: SpecCandidate): GCPCandidateInput {
  const authority = resolveCandidateAuthority(candidate);
  return {
    id: candidate.id,
    name: candidate.name,
    providerType: candidate.providerType,
    sourceType: candidate.sourceType,
    authority,
    apiId: candidate.apiId,
    tags: candidate.tags,
    supported: candidate.supported && isResolvableAuthority(authority),
    evidence: candidate.evidence
  };
}

function isExportableCandidate(candidate: SpecCandidate): boolean {
  const authority = resolveCandidateAuthority(candidate);
  return candidate.supported && isResolvableAuthority(authority);
}

interface ProbeOutcome {
  providers: SpecProvider[];
  probes: ProviderProbeResult[];
}

async function probeProviders(providers: SpecProvider[], core: ReporterLike): Promise<ProbeOutcome> {
  const available: SpecProvider[] = [];
  const probes: ProviderProbeResult[] = [];
  for (const provider of providers) {
    const status = await provider.probe();
    probes.push({ provider: provider.type, status });
    if (status === 'available') {
      available.push(provider);
    }
  }
  core.info(`Available providers: ${available.map((p) => p.type).join(', ') || 'none'}`);
  return { providers: available, probes };
}

function buildProviders(inputs: ResolvedInputs, dependencies: GCPDependencies, iacScan: IacScanResult): SpecProvider[] {
  if (dependencies.providers) {
    return dependencies.providers;
  }
  // Order must stay aligned with RETAINED_PROVIDER_ORDER in contracts.ts.
  return [
    new ApiGatewayProvider(dependencies.client, {
      projectId: inputs.projectId,
      location: inputs.location,
      apiId: inputs.apiId
    }),
    new CloudEndpointsProvider(dependencies.client, {
      projectId: inputs.projectId,
      apiId: inputs.apiId
    }),
    new ApigeeProvider(dependencies.client, { projectId: inputs.projectId, apiId: inputs.apiId }),
    new ApiHubProvider(dependencies.client, { projectId: inputs.projectId, apiId: inputs.apiId }),
    new ApigeeRegistryProvider(dependencies.client, { projectId: inputs.projectId, apiId: inputs.apiId }),
    new AppIntegrationProvider(dependencies.client, { projectId: inputs.projectId, apiId: inputs.apiId }),
    new ConnectorsCustomProvider(dependencies.client, { projectId: inputs.projectId, apiId: inputs.apiId }),
    new ApigeePortalProvider(dependencies.client, { projectId: inputs.projectId, apiId: inputs.apiId }),
    new VertexExtensionsProvider(dependencies.client, { projectId: inputs.projectId, location: inputs.location, apiId: inputs.apiId }),
    new DialogflowToolsProvider(dependencies.client, { projectId: inputs.projectId, apiId: inputs.apiId }),
    new CesToolsetsProvider(dependencies.client, { projectId: inputs.projectId, apiId: inputs.apiId }),
    new IacLocalProvider(iacScan)
  ];
}

function applyApiFilter(candidates: SpecCandidate[], apiFilter: RegExp | undefined): SpecCandidate[] {
  if (!apiFilter) return candidates;
  return candidates.filter((candidate) => apiFilter.test(candidate.name) || apiFilter.test(candidate.id.split('/').pop() ?? candidate.id));
}

/**
 * Partition candidates as [tier matches in tier order, unmatched in original stable order].
 * No candidate is deleted; the cap is applied after partitioning by the caller.
 */
export function partitionCandidates(candidates: SpecCandidate[], narrowing: NarrowingResult | undefined): SpecCandidate[] {
  if (!narrowing || narrowing.apiIds.length === 0) {
    return candidates;
  }
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const matched: SpecCandidate[] = [];
  for (const id of narrowing.apiIds) {
    const candidate = byId.get(id);
    if (candidate) matched.push(candidate);
  }
  const matchedIds = new Set(matched.map((candidate) => candidate.id));
  const unmatched = candidates.filter((candidate) => !matchedIds.has(candidate.id));
  return [...matched, ...unmatched];
}

async function collectCandidates(
  providers: SpecProvider[],
  core: ReporterLike
): Promise<SpecCandidate[]> {
  const all: SpecCandidate[] = [];
  for (const provider of providers) {
    try {
      const candidates = await provider.listCandidates();
      all.push(...candidates);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      core.warning(sanitizeLogMessage(`Provider ${provider.type} candidate enumeration failed: ${detail}`));
    }
  }
  return all;
}

async function runResolveOne(inputs: ResolvedInputs, dependencies: GCPDependencies): Promise<ExecutionResult> {
  const core = dependencies.core;

  // 1. Explicit api-id is a caller override: it always wins and bypasses the
  // repo-local shortcuts below, matching the documented precedence
  // (api-id -> repo-spec -> local IaC -> repository association). When api-id
  // is absent, a committed repo spec still wins before any cloud call so
  // spec-carrying repos never need GCP auth.
  const existingSpec = inputs.apiId ? undefined : await findExistingRepoSpecTyped(inputs.repoRoot);
  if (existingSpec?.ambiguousPaths && existingSpec.ambiguousPaths.length > 1) {
    const resolution: ResolutionResult = {
      status: 'unresolved',
      sourceType: 'manual-review',
      serviceName: inputs.expectedServiceName ?? 'unknown-service',
      confidence: 0,
      evidence: existingSpec.evidence ?? ['Repository contains multiple equally ranked specification documents']
    };
    return {
      mode: inputs.mode,
      discovered: [],
      resolution,
      outputs: buildExecutionOutputs({ mode: inputs.mode, discovered: [], resolution })
    };
  }
  if (existingSpec) {
    const resolution = chooseSource({
      existingSpecPath: existingSpec.path,
      existingSpecFormat: existingSpec.format,
      existingSpecEvidence: existingSpec.evidence,
      fallbackServiceName: inputs.expectedServiceName ?? inputs.repoContext.repoSlug?.split('/').pop()
    });
    return {
      mode: inputs.mode,
      discovered: [],
      resolution,
      outputs: buildExecutionOutputs({ mode: inputs.mode, discovered: [], resolution })
    };
  }

  // 2. Repo-local IaC scan (fingerprint + inline candidates).
  const iacScan = await scanGCPIac(inputs.repoRoot, inputs.outputDir);
  const iacCandidates = iacScan.candidates;
  if (!inputs.apiId && iacCandidates.length === 1 && iacCandidates[0]) {
    const only = iacCandidates[0];
    const provider = new IacLocalProvider(iacScan);
    const exportResult = await provider.exportSpec(only);
    const serviceName = resolveServiceName(only, inputs.serviceMapping);
    const written = await writeSpecExport(inputs, serviceName, exportResult, dependencies);
    const resolution: ResolutionResult = {
      status: 'resolved',
      sourceType: 'iac-embedded',
      serviceName,
      confidence: 100,
      authority: 'stored-authoritative',
      specPath: written.specPath,
      specFilesJson: written.specFilesJson,
      providerType: 'iac-local',
      specFormat: written.specFormat,
      ...(written.derived
        ? {
            derivedOpenApiPath: written.derived.path,
            derivedOpenApiVersion: written.derived.version,
            derivedOpenApiCompleteness: written.derived.completeness,
            derivedOpenApiFormat: written.derived.format,
            derivedOpenApiEvidence: written.derived.evidence
          }
        : {}),
      evidence: [...only.evidence, ...exportResult.evidence]
    };
    return {
      mode: inputs.mode,
      discovered: [],
      resolution,
      outputs: buildExecutionOutputs({ mode: inputs.mode, discovered: [], resolution })
    };
  }
  if (!inputs.apiId && iacCandidates.length > 1) {
    const signals = await collectRepoSignals({
      repoRoot: inputs.repoRoot,
      expectedServiceName: inputs.expectedServiceName,
      expectedApiIds: inputs.expectedApiIds,
      repoSlug: inputs.repoContext.repoSlug,
      iacFingerprint: iacScan.fingerprint
    });
    const ranked = rankServiceCandidates(iacCandidates.map(toCandidateInput), signals);
    const resolution: ResolutionResult = {
      status: 'unresolved',
      sourceType: 'manual-review',
      serviceName: inputs.expectedServiceName ?? 'unknown-service',
      confidence: ranked[0]?.confidence ?? 0,
      rankedCandidates: toAmbiguousViews(ranked),
      evidence: [`Repository IaC contains ${iacCandidates.length} inline OpenAPI documents; refusing to guess between them`]
    };
    return {
      mode: inputs.mode,
      discovered: [],
      resolution,
      outputs: buildExecutionOutputs({ mode: inputs.mode, discovered: [], resolution })
    };
  }

  // 3. Cloud discovery.
  if (inputs.preflightChecks) await dependencies.client.preflightProject(inputs.projectId);
  const providers = buildProviders(inputs, dependencies, iacScan);
  const { providers: availableProviders, probes } = inputs.preflightPermissionProbe
    ? await core.group('Probe available providers', () => probeProviders(providers, core))
    : { providers, probes: providers.map((provider) => ({ provider: provider.type, status: 'available' as const })) };

  const signals = await collectRepoSignals({
    repoRoot: inputs.repoRoot,
    expectedServiceName: inputs.expectedServiceName,
    expectedApiIds: inputs.expectedApiIds,
    repoSlug: inputs.repoContext.repoSlug,
    iacFingerprint: iacScan.fingerprint
  });

  const enumerated = applyApiFilter(await collectCandidates(availableProviders, core), inputs.apiFilter);

  // 3a. Explicit api-id is a caller selection with confidence 100.
  // Authority gate still applies: api-id cannot bypass local-derived /
  // metadata-only / unsupported-format (no opt-in input exists).
  if (inputs.apiId) {
    const requestedApiId = inputs.apiId;
    const target = enumerated.find((candidate) => candidate.apiId === requestedApiId || candidate.id === requestedApiId);
    if (target && !isExportableCandidate(target)) {
      const authority = resolveCandidateAuthority(target);
      const resolution: ResolutionResult = {
        status: 'unresolved',
        sourceType: 'manual-review',
        serviceName: resolveServiceName(target, inputs.serviceMapping),
        confidence: 100,
        authority,
        providerProbes: probes,
        rankedCandidates: toAmbiguousViews(rankServiceCandidates([toCandidateInput(target)], signals)),
        evidence: [
          ...target.evidence,
          `Authority ${authority} cannot auto-resolve even with explicit api-id`
        ]
      };
      return {
        mode: inputs.mode,
        discovered: [],
        resolution,
        outputs: buildExecutionOutputs({ mode: inputs.mode, discovered: [], resolution })
      };
    }
    if (target) {
      const provider = availableProviders.find((p) => p.type === target.providerType);
      if (provider) {
        const exportResult = await provider.exportSpec(target);
        const serviceName = resolveServiceName(target, inputs.serviceMapping);
        const written = await writeSpecExport(inputs, serviceName, exportResult, dependencies);
        const resolution: ResolutionResult = {
          status: 'resolved',
          sourceType: sourceTypeForProvider(target.providerType, target.sourceType),
          serviceName,
          confidence: 100,
          authority: resolveCandidateAuthority(target),
          specPath: written.specPath,
          specFilesJson: written.specFilesJson,
          ...(target.apiId ? { apiId: target.apiId } : {}),
          providerType: target.providerType,
          specFormat: written.specFormat,
          ...(written.derived
            ? {
                derivedOpenApiPath: written.derived.path,
                derivedOpenApiVersion: written.derived.version,
                derivedOpenApiCompleteness: written.derived.completeness,
                derivedOpenApiFormat: written.derived.format,
                derivedOpenApiEvidence: written.derived.evidence
              }
            : {}),
          providerProbes: probes,
          evidence: [`Caller-selected API ID ${inputs.apiId}`, ...target.evidence, ...exportResult.evidence]
        };
        return {
          mode: inputs.mode,
          discovered: [],
          resolution,
          outputs: buildExecutionOutputs({ mode: inputs.mode, discovered: [], resolution })
        };
      }
    }
    const resolution: ResolutionResult = {
      status: 'unresolved',
      sourceType: 'manual-review',
      serviceName: inputs.expectedServiceName ?? 'unknown-service',
      confidence: 0,
      providerProbes: probes,
      rankedCandidates: toAmbiguousViews(rankServiceCandidates(enumerated.map(toCandidateInput), signals).slice(0, inputs.maxCandidates)),
      evidence: [`Requested api-id was not found among ${enumerated.length} enumerated candidate(s)`]
    };
    return {
      mode: inputs.mode,
      discovered: [],
      resolution,
      outputs: buildExecutionOutputs({ mode: inputs.mode, discovered: [], resolution })
    };
  }

  // 3b. Narrow, partition, cap, rank, choose.
  const narrowing = await runNarrowingPipeline(
    {
      repoSlug: inputs.repoContext.repoSlug,
      projectId: inputs.projectId,
      serviceHints: signals.serviceHints,
      signals
    },
    enumerated.map((candidate): NarrowingCandidate => ({
      id: candidate.id,
      name: candidate.name,
      projectId: candidate.projectId,
      tags: candidate.tags
    }))
  );

  const partitioned = partitionCandidates(enumerated, narrowing);
  // Correctness decision (ranking + ambiguity) runs across every partitioned
  // candidate; the cap only bounds the serialized rankedCandidates view. Capping
  // before ranking could drop a tied candidate and fabricate a unique winner.
  const cappedCount = Math.max(0, partitioned.length - inputs.maxCandidates);

  const ranked = rankServiceCandidates(partitioned.map(toCandidateInput), signals);

  // A single exact canonical-tag selection has confidence 100.
  let best: RankedServiceCandidate | undefined;
  if (narrowing?.mode === 'select' && narrowing.apiIds.length === 1) {
    best = ranked.find((candidate) => candidate.resourceId === narrowing.apiIds[0]);
    if (best) {
      best.confidence = 100;
      best.ambiguous = false;
      best.evidence = [...best.evidence, ...narrowing.evidence];
    }
  }
  if (!best) {
    best = resolveServiceCandidate(partitioned.map(toCandidateInput), signals);
    if (best && narrowing) {
      best.evidence = [...best.evidence, ...narrowing.evidence];
    }
  }

  const narrowingMetadata = narrowing
    ? { tier: narrowing.tier, mode: narrowing.mode, droppedCount: narrowing.droppedCount }
    : undefined;

  if (
    best &&
    !best.ambiguous &&
    !narrowing?.conflict &&
    best.supported &&
    isResolvableAuthority(best.authority) &&
    best.confidence >= MINIMUM_RESOLVED_CONFIDENCE
  ) {
    const target = partitioned.find((candidate) => candidate.id === best?.resourceId);
    const provider = target ? availableProviders.find((p) => p.type === target.providerType) : undefined;
    if (target && provider && isExportableCandidate(target)) {
      try {
        const exportResult = await provider.exportSpec(target);
        const serviceName = resolveServiceName(target, inputs.serviceMapping);
        const written = await writeSpecExport(inputs, serviceName, exportResult, dependencies);
        const resolution: ResolutionResult = {
          status: 'resolved',
          sourceType: sourceTypeForProvider(target.providerType, target.sourceType),
          serviceName,
          confidence: best.confidence,
          authority: best.authority,
          specPath: written.specPath,
          specFilesJson: written.specFilesJson,
          ...(target.apiId ? { apiId: target.apiId } : {}),
          providerType: target.providerType,
          specFormat: written.specFormat,
          ...(written.derived
            ? {
                derivedOpenApiPath: written.derived.path,
                derivedOpenApiVersion: written.derived.version,
                derivedOpenApiCompleteness: written.derived.completeness,
                derivedOpenApiFormat: written.derived.format,
                derivedOpenApiEvidence: written.derived.evidence
              }
            : {}),
          ...(narrowingMetadata ? { narrowing: narrowingMetadata } : {}),
          providerProbes: probes,
          evidence: best.evidence
        };
        return {
          mode: inputs.mode,
          discovered: [],
          resolution,
          outputs: buildExecutionOutputs({ mode: inputs.mode, discovered: [], resolution })
        };
      } catch (error) {
        // The candidate resolved unambiguously; a failed export is a real
        // failure, not "nothing to onboard". Fail the step instead of silently
        // degrading to unresolved (which the composite pipeline treats as skip).
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(sanitizeLogMessage(`Export failed for resolved candidate ${best.serviceName}: ${detail}`), { cause: error });
      }
    }
  }

  // 3c. Manual review with capped ranked view.
  const resolution: ResolutionResult = {
    status: 'unresolved',
    sourceType: 'manual-review',
    serviceName: inputs.expectedServiceName ?? best?.serviceName ?? 'unknown-service',
    confidence: best?.confidence ?? 0,
    ...(best ? { authority: best.authority } : {}),
    ...(narrowingMetadata ? { narrowing: narrowingMetadata } : {}),
    providerProbes: probes,
    rankedCandidates: toAmbiguousViews(ranked.slice(0, inputs.maxCandidates)),
    evidence: [
      ...(best?.evidence ?? ['No candidates matched this repository']),
      ...(cappedCount > 0 ? [`Candidate cap hid ${cappedCount} lower-ranked candidate(s) from the serialized view (ranking used all candidates)`] : []),
      ...(inputs.repoContext.repoSlug && canonicalRepoLabelValue(inputs.repoContext.repoSlug)
        ? [`To resolve automatically, label the owning GCP resource with postman-repo=${canonicalRepoLabelValue(inputs.repoContext.repoSlug)} (or pass api-id explicitly)`]
        : [])
    ]
  };
  return {
    mode: inputs.mode,
    discovered: [],
    resolution,
    outputs: buildExecutionOutputs({ mode: inputs.mode, discovered: [], resolution })
  };
}

async function runDiscoverMany(inputs: ResolvedInputs, dependencies: GCPDependencies): Promise<ExecutionResult> {
  const core = dependencies.core;
  const iacScan = await scanGCPIac(inputs.repoRoot, inputs.outputDir);
  if (inputs.preflightChecks) await dependencies.client.preflightProject(inputs.projectId);
  const providers = buildProviders(inputs, dependencies, iacScan);
  const { providers: availableProviders, probes } = inputs.preflightPermissionProbe
    ? await core.group('Probe available providers', () => probeProviders(providers, core))
    : { providers, probes: providers.map((provider) => ({ provider: provider.type, status: 'available' as const })) };

  const enumerated = applyApiFilter(await collectCandidates(availableProviders, core), inputs.apiFilter);
  // R5.AC6: partition by repo narrowing BEFORE the cap so canonical-tag matches
  // survive max-candidates in discover-many exactly as they do in resolve-one.
  const signals = await collectRepoSignals({
    repoRoot: inputs.repoRoot,
    expectedServiceName: inputs.expectedServiceName,
    expectedApiIds: inputs.expectedApiIds,
    repoSlug: inputs.repoContext.repoSlug,
    iacFingerprint: iacScan.fingerprint
  });
  const narrowing = await runNarrowingPipeline(
    {
      repoSlug: inputs.repoContext.repoSlug,
      projectId: inputs.projectId,
      serviceHints: signals.serviceHints,
      signals
    },
    enumerated.map((candidate): NarrowingCandidate => ({
      id: candidate.id,
      name: candidate.name,
      projectId: candidate.projectId,
      tags: candidate.tags
    }))
  );
  const partitioned = partitionCandidates(enumerated, narrowing);
  const capped = partitioned.slice(0, inputs.maxCandidates);
  const summary: ExportSummary = { attempted: 0, exported: 0, failed: 0, skipped: enumerated.length - capped.length };
  const discovered: DiscoveredService[] = [];
  const writtenDirectories = new Map<string, { candidateId: string; path: string }>();

  for (const candidate of capped) {
    if (!isExportableCandidate(candidate)) {
      summary.skipped += 1;
      continue;
    }
    const provider = availableProviders.find((p) => p.type === candidate.providerType);
    if (!provider) {
      summary.skipped += 1;
      continue;
    }
    summary.attempted += 1;
    try {
      const exportResult = await provider.exportSpec(candidate);
      const serviceName = resolveServiceName(candidate, inputs.serviceMapping);
      const targetDirectory = path.posix.join(inputs.outputDir.split(path.sep).join('/'), projectFolderName(serviceName));
      const targetIdentity = targetDirectory.normalize('NFC').toLocaleLowerCase('en-US');
      const priorOwner = writtenDirectories.get(targetIdentity);
      if (priorOwner && priorOwner.candidateId !== candidate.id) {
        // A full export owns and atomically replaces the entire service
        // directory, so different root filenames are still a collision.
        throw new Error(
          `Service directory collision at ${targetDirectory} (${priorOwner.path}): already written by ${priorOwner.candidateId}`
        );
      }
      const written = await writeSpecExport(inputs, serviceName, exportResult, dependencies);
      writtenDirectories.set(targetIdentity, { candidateId: candidate.id, path: targetDirectory });
      discovered.push({
        serviceName,
        specPath: written.specPath,
        ...(candidate.apiId ? { apiId: candidate.apiId } : {}),
        providerType: candidate.providerType,
        authority: resolveCandidateAuthority(candidate),
        specFormat: written.specFormat,
        ...(written.derived
          ? {
              derivedOpenApiPath: written.derived.path,
              derivedOpenApiVersion: written.derived.version,
              derivedOpenApiCompleteness: written.derived.completeness,
              derivedOpenApiFormat: written.derived.format,
              derivedOpenApiEvidence: written.derived.evidence
            }
          : {})
      });
      summary.exported += 1;
    } catch (error) {
      summary.failed += 1;
      const detail = error instanceof Error ? error.message : String(error);
      core.warning(sanitizeLogMessage(`Export failed for ${candidate.name}: ${detail}`));
    }
  }

  if (summary.failed > 0) {
    core.warning(sanitizeLogMessage(`discover-many encountered ${summary.failed} export failure(s); strict mode marks resolution as unresolved`));
  }

  return {
    mode: inputs.mode,
    discovered,
    exportSummary: summary,
    outputs: buildExecutionOutputs({ mode: inputs.mode, discovered, exportSummary: summary, providerProbes: probes, narrowing })
  };
}

export function buildExecutionOutputs(result: {
  mode: ActionMode;
  discovered: DiscoveredService[];
  resolution?: ResolutionResult;
  exportSummary?: ExportSummary;
  providerProbes?: ProviderProbeResult[];
  narrowing?: NarrowingResult;
}): Record<string, string> {
  if (result.mode === 'discover-many') {
    const discovered = result.discovered;
    const summary = result.exportSummary ?? { attempted: discovered.length, exported: discovered.length, failed: 0, skipped: 0 };
    const unresolved = summary.failed > 0;
    return {
      'resolution-json': JSON.stringify({
        status: unresolved ? 'unresolved' : 'resolved',
        sourceType: 'discover-many',
        count: discovered.length,
        summary,
        providerProbes: result.providerProbes ?? []
      }),
      'resolution-status': unresolved ? 'unresolved' : 'resolved',
      'source-type': 'discover-many',
      'mapping-confidence': unresolved ? '0' : discovered.length > 0 ? '100' : '0',
      'spec-path': '',
      'spec-files-json': '',
      'api-id': '',
      'service-name': '',
      'services-json': JSON.stringify(discovered),
      'service-count': String(discovered.length),
      'export-summary-json': JSON.stringify(summary),
      'candidates-json': '',
      'provider-type': discovered.length > 0 ? (discovered[0]?.providerType ?? '') : '',
      'spec-format': discovered.length > 0 ? (discovered[0]?.specFormat ?? '') : '',
      'contract-origin': '',
      'contract-metadata-path': '',
      'variant-count': '',
      'derived-openapi-path': '',
      'derived-openapi-version': '',
      'derived-openapi-completeness': '',
      'derived-openapi-format': '',
      'derived-openapi-evidence-json': '',
      'narrowing-strategy': result.narrowing?.tier ?? 'none'
    };
  }

  const resolution = result.resolution ?? {
    status: 'unresolved' as const,
    sourceType: 'manual-review' as const,
    serviceName: 'unknown-service',
    confidence: 0,
    evidence: ['No resolution result produced']
  };
  const resolutionWithProbes = {
    ...resolution,
    providerProbes: resolution.providerProbes ?? result.providerProbes ?? [],
    // Evidence is the human-facing leak surface (summaries, logs, PR comments);
    // sanitize it at the serialization boundary. Machine-facing fields such as
    // apiId and specPath stay verbatim because the composite pipeline consumes them.
    evidence: (resolution.evidence ?? []).map(sanitizeLogMessage)
  };
  return {
    'resolution-json': JSON.stringify(resolutionWithProbes),
    'resolution-status': resolution.status,
    'source-type': resolution.sourceType,
    'mapping-confidence': String(resolution.confidence),
    'spec-path': resolution.specPath ?? '',
    'spec-files-json': resolution.specFilesJson ?? '',
    'api-id': resolution.apiId ?? '',
    'service-name': resolution.serviceName,
    'services-json': '[]',
    'service-count': '0',
    'export-summary-json': JSON.stringify({ attempted: 0, exported: 0, failed: 0, skipped: 0 }),
    'candidates-json':
      resolution.status === 'unresolved' && (resolution.rankedCandidates?.length ?? 0) >= 2
        ? JSON.stringify(resolution.rankedCandidates)
        : '',
    'provider-type': resolution.providerType ?? '',
    'spec-format': resolution.specFormat ?? '',
    'contract-origin': '',
    'contract-metadata-path': '',
    'variant-count': '',
    'derived-openapi-path': resolution.derivedOpenApiPath ?? '',
    'derived-openapi-version': resolution.derivedOpenApiVersion ?? '',
    'derived-openapi-completeness': resolution.derivedOpenApiCompleteness ?? '',
    'derived-openapi-format': resolution.derivedOpenApiFormat ?? '',
    'derived-openapi-evidence-json': JSON.stringify(resolution.derivedOpenApiEvidence ?? []),
    'narrowing-strategy': resolution.narrowing?.tier ?? 'none'
  };
}

export async function execute(inputs: ResolvedInputs, dependencies: GCPDependencies): Promise<ExecutionResult> {
  resolvePathWithinRoot(inputs.repoRoot, inputs.outputDir, 'output-dir');
  if (inputs.mode === 'discover-many') {
    return runDiscoverMany(inputs, dependencies);
  }
  return runResolveOne(inputs, dependencies);
}

export type { RepoSignals };
