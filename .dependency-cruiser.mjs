// Architecture boundary rules enforced by `pnpm check`.
const exact = (names) => `^scripts/(${names.join('|')})\\.ts$`;
const pureNames = [
  'review-protocol', 'review-result', 'review-language', 'review-budget',
  'review-pricing', 'review-usage', 'publication', 'review-render',
];
const foundationNames = [
  ...pureNames, 'cli', 'github-api', 'git', 'review-diff-lines', 'write-review-input', 'load-review-prompt', 'pr-image-attachments',
];
const domainNames = [
  'attribute-review-sources', 'find-review-checkpoint', 'find-review-request', 'list-review-associations',
  'prepare-review-input', 'prepare-review-sources', 'prepare-review-workspace', 'refresh-review-discussion',
  'resolve-review-snapshot', 'review-coverage', 'validate-review-trigger',
];
const orchestrationNames = [
  'configure-review-fast-mode', 'prepare-review-context', 'prepare-review-publication',
  'publish-review', 'publish-review-run', 'read-related-pr', 'refresh-lark-user-token', 'extract-pr-video-sheets',
];
const pure = exact(pureNames);
const foundation = exact(foundationNames);
const domain = exact(domainNames);
const orchestration = exact(orchestrationNames);
const classified = exact([...foundationNames, ...domainNames, ...orchestrationNames]);

/** @type {import('dependency-cruiser').IConfiguration} */
export default {
  forbidden: [
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
    { name: 'scripts-must-be-classified', severity: 'error', from: { path: '^scripts/', pathNot: classified }, to: {} },
    { name: 'scripts-target-must-be-classified', severity: 'error', from: {}, to: { path: '^scripts/', pathNot: classified } },
    { name: 'scripts-orphan-must-be-classified', severity: 'error', from: { path: '^scripts/', pathNot: classified, orphan: true }, to: {} },
    { name: 'worker-isolated', severity: 'error', from: { path: '^worker/' }, to: { dependencyTypes: ['local'], pathNot: '^worker/' } },
    { name: 'fast-mode-standalone', severity: 'error', from: { path: '^scripts/configure-review-fast-mode\\.ts$' }, to: { dependencyTypes: ['local'] } },
    { name: 'no-prod-to-test', severity: 'error', from: { path: '^(scripts|worker|\\.github/pi-extensions)/' }, to: { path: '^test/' } },
    { name: 'scripts-no-extensions-or-worker', severity: 'error', from: { path: '^scripts/' }, to: { path: '^(\\.github/pi-extensions|worker)/' } },
    { name: 'pure-modules-no-io', severity: 'error', from: { path: pure }, to: { dependencyTypesNot: ['local'] } },
    { name: 'pure-modules-only-pure', severity: 'error', from: { path: pure }, to: { dependencyTypes: ['local'], pathNot: pure } },
    { name: 'foundation-only-foundation', severity: 'error', from: { path: foundation }, to: { path: '^scripts/', pathNot: foundation } },
    { name: 'domain-no-orchestration', severity: 'error', from: { path: domain }, to: { path: orchestration } },
  ],
  options: {
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    doNotFollow: { path: 'node_modules' },
  },
};
