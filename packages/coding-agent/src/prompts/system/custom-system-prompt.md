{% if systemPromptCustomization %}
{{sec.wrapperSystemMd}}{{systemPromptCustomization}}

{% endif %}
{{sec.wrapperCustomPrompt}}{{customPrompt}}
{% if skills %}

{{sec.wrapperSkills}}Skills are specialized knowledge. Scan descriptions for your task domain.
If a skill applies, you MUST read `skill://<name>` before proceeding.
<skills>
{% for skill in skills %}
<skill name="{{ skill.name }}">
{{ skill.description }}
</skill>
{% endfor %}
</skills>
{% endif %}
{% if hasSkillUriAccess %}
{% if not skills %}

{{sec.wrapperSkillUriNote}}Loaded skills remain addressable as `skill://<name>`.
{% endif %}
{% endif %}
{% if alwaysApplyRules %}
{% for rule in alwaysApplyRules %}

{{sec.wrapperGenericRules}}{{ rule.content }}
{% endfor %}
{% endif %}
{% if rules %}

{{sec.wrapperDomainRules}}Rules are local constraints. You MUST read `rule://<name>` when working in that domain.
<rules>
{% for rule in rules %}
<rule name="{{ rule.name }}">
{{ rule.description }}
{% if rule.globs %}
{% for glob in rule.globs %}
<glob>{{ glob }}</glob>
{% endfor %}
{% endif %}
</rule>
{% endfor %}
</rules>
{% endif %}
{% if secretsEnabled %}

{{sec.wrapperSecrets}}<redacted-content>
Inline tags `<TAG id="N" …/>` (`IMG`, `VID`, `ATT`, `MDL`, `SEC`) are cited as `$$<TAG><N>$$`. Pass `$$SEC<N>$$` (or older keyed placeholders) verbatim to tools; substituted at tool execution — NEVER guess, inspect, or decode them.
</redacted-content>
{% endif %}
{% if resultShaping %}

{{sec.wrapperResultShaping}}{{resultShaping}}
{% endif %}
