# Project templates

An OMA Projects template is a replayable project plan. It fixes which worklines a project has, which ones wait for which, what each one delivers, and how the result is accepted; the coordinator only writes each workline's goal-specific brief. Loading a template produces an ordinary [`PlanArtifact`](plan-replay.md), so a project started from a template runs, stores, and replays like any other OMA plan.

OMA Projects is under active development and not ready for use yet: `@open-multi-agent/projects` is not published to npm, so the code on this page runs only inside this repository, and the template format may change without notice.

This page is the format reference. The [sample template](../packages/projects/sample-template/) uses every part of it and is the place to start a new one.

## Folder layout

One template is one folder:

```
<template id>/
  template.yaml   metadata, inputs, worklines, deliverables, acceptance
  README.md       what the template is for, written for people
  skills/         skills and Claude-format plugins the worklines use
  checks/         acceptance scripts
  examples/       sample deliverables shown in the template library
```

`template.yaml` and `README.md` are required; the three folders are needed only when something refers to them. `examples/` is not read by the loader. Keep one example per language you show, for example `examples/en/` and `examples/zh-CN/`.

## Where templates are found

| Folder | Holds |
|---|---|
| `packages/projects/templates/` | Templates that ship with OMA Projects. Contributions arrive as pull requests here, under the MIT License only. |
| `<projects root>/.oma/templates/` | Templates the user added; the projects root is `~/OMA Projects` by default. |

`listTemplates(defaultTemplateDirs(root))` reads both, bundled first. Each folder holds one subfolder per template. Subfolders whose name starts with `.` or `_`, and subfolders without a `template.yaml`, are skipped; a symbolic link to a template folder is read like the folder itself. When two templates share an `id`, the first one found wins and the other is reported as a problem.

## `template.yaml`

```yaml
formatVersion: 1
id: sample-explainer
name: Sourced explainer
description: Collects sources on a topic, then writes a short explainer that cites them.
version: 0.1.0
author: OMA Projects
license: MIT
category: research-consulting
language: auto
goalExample: Explain how passkeys replace passwords, for a team that runs its own login service.
limits:
  maxWords: 800
  maxMinutes: 15

inputs:
  - id: audience
    label: Who will read the explainer
    required: false

worklines:
  - id: sources
    name: Sources
    brief: "Find five to eight reliable sources on the topic of the goal: {{goal}}."
    outputs: [sources.md]
  - id: explainer
    name: Explainer
    dependsOn: [sources]
    brief: "Write a short explainer of the topic. Audience: {{inputs.audience}}."
    skills: [plain-language]
    outputs: [explainer.md]

deliverables:
  - { workline: explainer, path: explainer.md, title: Explainer }

acceptance:
  worklines:
    explainer:
      script:
        - { minWords: 300, minHeadings: 2 }
        - run: checks/cites-sources.mjs
      rubric:
        - Every factual claim cites a source from sources.md.
  project:
    manual:
      - Skim the explainer once before sharing it.

coordinator:
  notes: Lead the final report with the explainer's one-paragraph answer.
```

### Metadata

| Field | Required | Value |
|---|---|---|
| `formatVersion` | no | `1`, the only format this release reads. |
| `id` | yes | Lowercase letters, digits, and single hyphens, at most 64 characters, and not a device name Windows reserves (`con`, `nul`, `com1`, and so on). Quote an id that YAML would read as a number, such as `"2026"`. Unique among loaded templates. |
| `name` | yes | Short title. |
| `description` | yes | One sentence, in English, shown under the title in the library. |
| `version` | yes | Semantic version, such as `0.1.0`. |
| `author`, `license` | no | Who maintains it and its license. Bundled templates are `MIT`. |
| `category` | yes | One of `software-development`, `marketing-content`, `research-consulting`, `financial-research`. The library groups by it and shows its localized name. A new category needs a code change that adds its UI name. |
| `goalExample` | no | A goal the UI fills in when the user picks the template; the user edits it from there. |

Write the template itself in English. The deliverables follow `language`.

### Output language and limits

| Field | Default | Value |
|---|---|---|
| `language` | `auto` | `auto` writes every output in the language the user wrote the goal in. A language tag such as `en` or `zh-CN` fixes it. The caller of `templateToPlan` can override either. |
| `limits.maxWords` | none | Each workline is told to keep each output file under this many words. |
| `limits.maxMinutes` | none | Each workline is told to finish within this many minutes. It is also the cap the run manager can enforce. |

Agents read their user's own global instructions, which may be in a different language, so the task text states the language explicitly instead of relying on the goal. Top-level `limits` apply to every workline; a workline's own `limits` override them field by field.

### Inputs

What the user gives besides the goal. The goal itself is always present and is not declared.

| Field | Required | Value |
|---|---|---|
| `id` | yes | Same rules as the template `id`; `goal` is reserved. |
| `label` | yes | What to ask the user for. |
| `kind` | no | `text` (default) or `files`, a list of paths. |
| `required` | no | Default `true`. Making a plan without a required input fails. |
| `example` | no | Sample value shown to the user. |

### Worklines

| Field | Required | Value |
|---|---|---|
| `id` | yes | Same rules as the template `id`. It becomes the task id in the plan and the name of the workline's output folder, `outputs/<id>/`. |
| `name` | yes | Shown on the plan and the board. |
| `brief` | yes | The task for the agent. `{{goal}}` and `{{inputs.<id>}}` are replaced with the user's values; an optional input that was not given becomes `not specified`. The coordinator may replace the whole brief with one written for the goal. |
| `dependsOn` | no | Ids of worklines that must finish first. Their outputs are listed in this workline's task. Worklines with no path between them run in parallel. |
| `agent` | no | `any` (default) runs on any signed-in agent; `code` needs one that can change a code repository. |
| `skills` | no | Names of folders under `skills/` to install into this workline's working directory. |
| `outputs` | yes | Files the workline writes, relative to its output folder, with forward slashes. Each name must also be valid on Windows: none of `<>:"\|?*`, no trailing dot or space, no reserved device name. |
| `limits` | no | `maxWords` and `maxMinutes` for this workline only. |

The dependency graph must not loop back on itself, and every `dependsOn` entry must name a workline in the same template.

### Deliverables

What the project hands back. Leave `deliverables` out and every output of every workline is a required deliverable.

| Field | Required | Value |
|---|---|---|
| `workline` | yes | The workline that writes it. |
| `path` | yes | One of that workline's `outputs`. |
| `title` | no | Label in the deliverables view; defaults to the file name. |
| `format` | no | `markdown`, `html`, `text`, `json`, `csv`, `xlsx`, `docx`, `pptx`, `pdf`, `image`, or `diff`. Inferred from the file extension when left out; required when the extension is not one of these. |
| `required` | no | Default `true`. |

### Acceptance

Rules for checking a workline's outputs when it finishes, and the whole project when every workline has finished. A workline without rules is accepted as it is.

```yaml
acceptance:
  worklines:
    <workline id>:
      script: [...]
      rubric: [...]
      manual: [...]
  project:
    requireAllDeliverables: true
    script: [...]
    rubric: [...]
    manual: [...]
```

| Field | Value |
|---|---|
| `script` | Deterministic checks, run first. A list, or a single check written as a mapping. |
| `rubric` | Statements a reviewer agent judges the outputs against. |
| `manual` | Things a person checks before the result counts as accepted. |
| `requireAllDeliverables` | Project only, default `true`: every required deliverable must exist. |

Each script check is either a script or a set of rules applied to one output file:

| Field | Value |
|---|---|
| `run` | A Node.js script under `checks/`. It runs with the workline's output folder as the working directory; exit code 0 passes, and what it prints is the reason it failed. Takes no other fields. |
| `file` | The output the rules below apply to; defaults to the workline's first output. |
| `minWords`, `maxWords` | Word count bounds. |
| `minHeadings` | Markdown headings, levels 1 to 4. |
| `minLinks` | Distinct `http` or `https` links. |
| `requireTable` | `true` requires a Markdown table. |
| `mustMention` | Strings the file must contain, such as upstream file names. |

Project checks can only `run` a script. The loader validates these fields and that each script exists; running them is the job of the acceptance runner.

### Coordinator

`coordinator.notes` is passed to the coordinator, for example what to lead the final report with.

## Skills and plugins

Each name in a workline's `skills` is a folder under `skills/`, either:

- **A skill**: `skills/<name>/SKILL.md`, with YAML frontmatter whose `name` equals the folder name and which has a `description`. Other files in the folder travel with it.
- **A Claude-format plugin**: `skills/<name>/.claude-plugin/plugin.json` (a JSON object with a `name`) and at least one skill in `skills/<name>/skills/<skill>/SKILL.md`. Commands, agents, and other plugin parts travel with it.

`installWorklineSkills(template, worklineId, workdir)` copies them into the workline's working directory before it starts, replacing earlier copies:

| Source | Copied to |
|---|---|
| Skill `<name>` | `.claude/skills/<name>/` for Claude Code and `.agents/skills/<name>/` for Codex and other agents that read that folder |
| Plugin `<name>` | The whole plugin to `.oma/plugins/<name>/`, returned in `pluginDirs` for Claude Code's `--plugin-dir`; each of its skills to `.agents/skills/<skill>/` |

Plugin skills are not also copied to `.claude/skills/`, so Claude Code does not load them twice. Two skills of one workline may not install under the same name. A skill or plugin taken from elsewhere keeps its license file in its folder.

## From template to plan

```typescript
import { loadTemplate, templateToPlan, installWorklineSkills } from '@open-multi-agent/projects'

const template = await loadTemplate('/path/to/sample-template')
const plan = templateToPlan(template, {
  goal: 'Explain how passkeys replace passwords',
  inputs: { audience: 'Backend engineers' },
  briefs: { explainer: 'A brief the coordinator wrote for this goal' }, // optional
  assignees: { sources: 'codex', explainer: 'claude' },                 // optional
  projectDir: '/Users/me/OMA Projects/Passkeys',                         // optional
})
await installWorklineSkills(template, 'explainer', '/Users/me/OMA Projects/Passkeys/outputs/explainer')
```

`templateToPlan` makes one task per workline, in template order. The task id is the workline id, the title is its name, `dependsOn` is copied, and `assignee` comes from `assignees`. The description holds the goal, the brief, the inputs given, the upstream outputs to read, the files to write, the output language, and the limits. With `projectDir` the paths in it are absolute; without it they are relative to the project folder. It throws `TemplatePlanError` for an empty goal, a missing required input, or an unknown id in `inputs`, `briefs`, or `assignees`.

## Errors

`loadTemplate` checks the whole folder and throws one `TemplateError` listing every problem it found, not just the first. Each entry in `error.issues` has the file, the field path, the line and column when the problem has a place in the file, and a message:

```
Invalid project template at /path/to/my-template:
  template.yaml:14:17 worklines[1].dependsOn[0]: "aa" is not a workline id; did you mean "a"?
  template.yaml:15:17 worklines[2].dependsOn[0]: dependency cycle: b -> c -> b
  skills/plain-language/SKILL.md: frontmatter needs a description
```

Unknown fields are errors too, so a misspelled field name is reported instead of silently ignored. `parseTemplateSpec(text)` runs the same checks on the text of a `template.yaml` without touching the disk, except the ones that need the folder: `README.md`, skills, and check scripts. `listTemplates` collects a `TemplateError` per broken folder in `problems` and keeps loading the rest.
