import type { RuleFormat } from './rule-format.js';
import { mergeRuleBodyIntoTeamMd, ruleBodyEqualsTeamMd, verbatimRule } from './team-rule.js';

/**
 * Grok rules (`.grok/rules/*.md`, `~/.grok/rules/*.md`). Grok loads each one
 * whole whatever its frontmatter says, so the team `.md` goes as it is: its
 * `paths` tell the model which files the rule is about.
 *
 * Grok reads only the top level of its rules directory (2.0.25), so a
 * namespaced rule is written flat (`flat`): `rules/fe/style.md` becomes
 * `fe.style.md`.
 */
export const GROK_RULE_FORMAT: RuleFormat = {
  extension: '.md',
  render: verbatimRule,
  bodyEquals: ruleBodyEqualsTeamMd,
  mergeBodyIntoTeam: mergeRuleBodyIntoTeamMd,
  scopeFields: [],
  flat: true,
};
