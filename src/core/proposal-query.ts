// Keep the trailing ASCII space as an explicit complete-name operator.
const NAME = /^(?:~?[A-Za-z_]\w*)(?:(?:::|\.)~?[A-Za-z_]\w*)*$/u;
export function exactProposalName(query: string): string | undefined {
  const name = query.trim();
  return / $/u.test(query) && NAME.test(name) ? name : undefined;
}
export function normalizeProposalQuery(raw: string): string {
  const query = Array.from(raw.trim()).slice(0, 400).join('');
  return exactProposalName(raw) === query ? query + ' ' : query;
}
export function mayAutoRecommendProposal(query: string): boolean {
  const name = query.trim();
  return NAME.test(name) && name.length >= 3 && name.length <= 96;
}
