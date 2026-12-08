import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

import { actionContract, contractInputNames, contractOutputNames } from '../src/contracts.js';
import { buildExecutionOutputs, resolveInputs } from '../src/runtime.js';

const repoRoot = resolve(import.meta.dirname, '..');
const actionManifest = parse(readFileSync(resolve(repoRoot, 'action.yml'), 'utf8')) as {
  description: string;
  inputs: Record<string, { description?: string; required?: boolean; default?: string }>;
  outputs: Record<string, { description?: string }>;
};

const LOCKED_OUTPUT_ORDER = [
  'resolution-json',
  'resolution-status',
  'source-type',
  'mapping-confidence',
  'spec-path',
  'spec-files-json',
  'api-id',
  'service-name',
  'services-json',
  'service-count',
  'export-summary-json',
  'candidates-json',
  'provider-type',
  'spec-format',
  'contract-origin',
  'contract-metadata-path',
  'variant-count',
  'derived-openapi-path',
  'derived-openapi-version',
  'derived-openapi-completeness',
  'derived-openapi-format',
  'derived-openapi-evidence-json',
  'narrowing-strategy'
];

const LOCKED_INPUT_ORDER = [
  'mode',
  'project-id',
  'location',
  'api-id',
  'repo-slug',
  'expected-service-name',
  'expected-api-ids-json',
  'service-mapping-json',
  'output-dir',
  'postman-api-key',
  'postman-access-token',
  'postman-region'
];

describe('action contract', () => {
  it('GCP-CONTRACT-001: action.yml and actionContract declare the locked inputs and outputs in order', () => {
    expect(Object.keys(actionManifest.inputs)).toEqual(LOCKED_INPUT_ORDER);
    expect(contractInputNames).toEqual(LOCKED_INPUT_ORDER);
    expect(Object.keys(actionManifest.outputs)).toEqual(LOCKED_OUTPUT_ORDER);
    expect(contractOutputNames).toEqual(LOCKED_OUTPUT_ORDER);
    expect(actionContract.name).toBe('Postman Enterprise Automation: GCP Spec Discovery');
  });

  it('keeps every action.yml output description aligned with the contract', () => {
    for (const name of contractOutputNames) expect(actionManifest.outputs[name]?.description).toBe(actionContract.outputs[name].description);
  });

  it('keeps every action.yml input description aligned with the contract', () => {
    for (const name of contractInputNames) expect(actionManifest.inputs[name]?.description).toBe(actionContract.inputs[name].description);
  });

  it('keeps marketplace description within GitHub limits', () => {
    expect(actionManifest.description.length).toBeGreaterThan(0);
    expect(actionManifest.description.length).toBeLessThanOrEqual(125);
    expect(actionManifest.description).toBe(actionContract.description);
  });

  it('GCP-CONTRACT-002: mode/project/location defaults and validation are locked', () => {
    const base = { GITHUB_WORKSPACE: '/tmp/example-repo', INPUT_PROJECT_ID: 'sample-project-123' };
    expect(resolveInputs({ ...base }).mode).toBe('resolve-one');
    expect(resolveInputs({ ...base }).projectId).toBe('sample-project-123');
    expect(resolveInputs({ ...base }).location).toBe('global');
    expect(resolveInputs({ ...base, INPUT_MODE: 'discover-many' }).mode).toBe('discover-many');
    expect(() => resolveInputs({ ...base, INPUT_MODE: 'anything-else' })).toThrow(
      'mode must be resolve-one or discover-many, got: anything-else'
    );
    expect(() => resolveInputs({ GITHUB_WORKSPACE: '/tmp/example-repo' })).toThrow('project-id is required');
    expect(() => resolveInputs({ ...base, INPUT_PROJECT_ID: 'INVALID' })).toThrow('project-id must be a valid Google Cloud project ID, got: INVALID');
    expect(() => resolveInputs({ ...base, INPUT_LOCATION: 'us-central1' })).toThrow('location must be global in v1.0.0, got: us-central1');
  });


  it('GCP-CONTRACT-006: api-id accepts every documented explicitly selectable resource shape', () => {
    const base = { GITHUB_WORKSPACE: '/tmp/example-repo', INPUT_PROJECT_ID: 'sample-project-123' };
    const accepted = [
      'projects/sample-project-123/locations/global/apis/payments/configs/v1',
      'services/payments.endpoints.sample-project-123.cloud.goog/configs/2026-01-01r0',
      'organizations/sample-project-123/apis/payments/revisions/3',
      'organizations/sample-project-123/environments/test/archiveDeployments/archive-1',
      'projects/sample-project-123/locations/global/apis/payments/versions/v1/specs/main',
      'projects/sample-project-123/locations/global/apis/payments/versions/v1/specs/main#BOOSTED_SPEC_CONTENT',
      'projects/sample-project-123/locations/global/apis/payments/versions/v1/specs/main#GATEWAY_OPEN_API_SPEC',
      'organizations/sample-project-123/sites/dev-portal/apidocs/12345',
      'projects/sample-project-123/locations/global/agents/support/tools/lookup',
      'projects/sample-project-123/locations/us-central1/extensions/ext-1',
      'projects/sample-project-123/locations/global/apps/support/tools/tool-1',
      'projects/sample-project-123/locations/global/apps/support/toolsets/ts-1',
      'projects/sample-project-123/locations/global/apps/support/toolsets/ts-1/tools/tool-1'
    ];
    for (const apiId of accepted) {
      expect(resolveInputs({ ...base, INPUT_API_ID: apiId }).apiId).toBe(apiId);
    }
    expect(() => resolveInputs({ ...base, INPUT_API_ID: 'not/a/resource' })).toThrow(/api-id must be a full/);
    // Cross-project names for the newly accepted shapes stay rejected.
    expect(() => resolveInputs({ ...base, INPUT_API_ID: 'organizations/other-org/sites/s/apidocs/1' })).toThrow(/Apigee portal org/);
    expect(() => resolveInputs({ ...base, INPUT_API_ID: 'projects/other-project/locations/global/agents/a/tools/t' })).toThrow(/Dialogflow agent/);
    expect(() => resolveInputs({ ...base, INPUT_API_ID: 'projects/other-project/locations/us-central1/extensions/e' })).toThrow(/Vertex extension registry/);
  });

  it('GCP-CONTRACT-005: buildExecutionOutputs emits all 23 keys in both modes with locked empty behavior', () => {
    const resolveOne = buildExecutionOutputs({
      mode: 'resolve-one',
      discovered: [],
      resolution: {
        status: 'resolved',
        sourceType: 'api-gateway-config',
        serviceName: 'payments',
        confidence: 100,
        specPath: 'discovered-specs/payments/index.json',
        apiId: 'projects/sample-project-123/locations/global/apis/payments/configs/v1',
        providerType: 'api-gateway',
        specFormat: 'openapi-json',
        evidence: ['test']
      }
    });
    expect(Object.keys(resolveOne)).toEqual(LOCKED_OUTPUT_ORDER);
    expect(resolveOne['spec-files-json']).toBe('');
    expect(resolveOne['services-json']).toBe('[]');
    expect(resolveOne['service-count']).toBe('0');
    expect(resolveOne['export-summary-json']).toBe(JSON.stringify({ attempted: 0, exported: 0, failed: 0, skipped: 0 }));
    expect(resolveOne['contract-origin']).toBe('');
    expect(resolveOne['contract-metadata-path']).toBe('');
    expect(resolveOne['variant-count']).toBe('');
    expect(resolveOne['candidates-json']).toBe('');

    const discoverMany = buildExecutionOutputs({
      mode: 'discover-many',
      discovered: [
        {
          serviceName: 'payments',
          specPath: 'discovered-specs/payments/index.json',
          providerType: 'api-gateway',
          authority: 'stored-authoritative',
          specFormat: 'openapi-json'
        }
      ],
      exportSummary: { attempted: 1, exported: 1, failed: 0, skipped: 0 }
    });
    expect(Object.keys(discoverMany)).toEqual(LOCKED_OUTPUT_ORDER);
    expect(discoverMany['spec-files-json']).toBe('');
    expect(discoverMany['source-type']).toBe('discover-many');
    expect(discoverMany['resolution-status']).toBe('resolved');
    expect(discoverMany['mapping-confidence']).toBe('100');
    expect(discoverMany['service-count']).toBe('1');

    const discoverManyFailed = buildExecutionOutputs({
      mode: 'discover-many',
      discovered: [],
      exportSummary: { attempted: 2, exported: 1, failed: 1, skipped: 0 }
    });
    expect(discoverManyFailed['resolution-status']).toBe('unresolved');
    expect(discoverManyFailed['mapping-confidence']).toBe('0');
  });

  it('GCP-CONTRACT-005b: unresolved with >=2 ranked candidates serializes candidates-json', () => {
    const outputs = buildExecutionOutputs({
      mode: 'resolve-one',
      discovered: [],
      resolution: {
        status: 'unresolved',
        sourceType: 'manual-review',
        serviceName: 'unknown-service',
        confidence: 30,
        rankedCandidates: [
          { rank: 1, serviceName: 'a', resourceId: 'projects/p/locations/global/apis/a/configs/v1', providerType: 'api-gateway', authority: 'stored-authoritative', confidence: 30, supported: true, evidence: [] },
          { rank: 2, serviceName: 'b', resourceId: 'projects/p/locations/global/apis/b/configs/v1', providerType: 'api-gateway', authority: 'stored-authoritative', confidence: 30, supported: true, evidence: [] }
        ],
        evidence: []
      }
    });
    expect(outputs['resolution-status']).toBe('unresolved');
    expect(JSON.parse(outputs['candidates-json'] as string)).toHaveLength(2);
    expect(outputs['narrowing-strategy']).toBe('none');
  });
});
