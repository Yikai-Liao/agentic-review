// Architecture boundary rules enforced by `pnpm check`.
const foundation = '^scripts/(review-protocol|github-api|git|review-result|review-language|review-budget|review-pricing|review-usage|publication|review-render|review-diff-lines|write-review-input|load-review-prompt)\\.ts$';
const orchestration = '^scripts/(prepare-review-context|prepare-review-publication|publish-review|publish-review-run|read-related-pr|refresh-lark-user-token|configure-review-fast-mode)\\.ts$';

/** @type {import('dependency-cruiser').IConfiguration} */
export default {
  forbidden: [
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
    { name: 'worker-isolated', severity: 'error', from: { path: '^worker/' }, to: { dependencyTypes: ['local'], pathNot: '^worker/' } },
    { name: 'fast-mode-standalone', severity: 'error', from: { path: '^scripts/configure-review-fast-mode\\.ts$' }, to: { dependencyTypes: ['local'] } },
    { name: 'no-prod-to-test', severity: 'error', from: { path: '^(scripts|worker|\\.github/pi-extensions)/' }, to: { path: '^test/' } },
    { name: 'scripts-no-extensions-or-worker', severity: 'error', from: { path: '^scripts/' }, to: { path: '^(\\.github/pi-extensions|worker)/' } },
    { name: 'foundation-only-foundation', severity: 'error', from: { path: foundation }, to: { path: '^scripts/', pathNot: foundation } },
    { name: 'domain-no-orchestration', severity: 'error', from: { path: '^scripts/', pathNot: orchestration }, to: { path: orchestration } },
    { name: 'review-render-pure', severity: 'error', from: { path: '^scripts/review-render\\.ts$' }, to: { dependencyTypes: ['core'], path: '^(fs|child_process|http|https|net|tls)' } },
  ],
  options: {
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    doNotFollow: { path: 'node_modules' },
  },
};
