import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import {
  buildSkillFile,
  getCliBinDirForInstructions,
  readRenderedInstructions,
} from '../../src/main/agent-instructions';
import {
  ensureClaudeContext,
  ensureClaudeSkill,
  getClaudeMdPath,
  getClaudeSkillPath,
  removeClaudeContext,
} from '../../src/main/claude-context';

let tmp: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-config-dir-'));
  saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = tmp;
  process.env.HOME = tmp;
  expect(os.homedir()).toBe(tmp);
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const read = (file: string) => fs.readFileSync(file, 'utf-8');

/** Captured from v2.76.0: what the default dir gets must not move by a byte. */
const GOLDEN_STUB = `<!-- wmux:start — AUTO-MANAGED BY wmux. Do not edit this section manually. -->

# wmux

wmux is a terminal multiplexer with a browser panel the user watches. This file is
global, so this session may not be running inside it. Before you browse the web,
show the user a markdown document, stop to ask them something, or run work in the
background, check once per session:

\`\`\`bash
wmux ping                     # "pong" → wmux is here
"{{CLI}}/wmux" ping
\`\`\`

Run the second line when the first answers anything but \`pong\` (wmux is on PATH only
in terminals it started). If either answers \`pong\`, load the \`wmux\` skill, or read
\`{{SKILL}}\`, and follow it. If neither does, ignore this section.

<!-- wmux:end -->
`;

const withPlaceholders = (content: string) =>
  content
    .split(getClaudeSkillPath()).join('{{SKILL}}')
    .split(getCliBinDirForInstructions()).join('{{CLI}}');

describe('default dir, golden bytes', () => {
  it('writes the same CLAUDE.md and SKILL.md, twice, and removes both', () => {
    ensureClaudeContext();
    const skill = buildSkillFile(readRenderedInstructions()!);
    for (let pass = 0; pass < 2; pass++) {
      expect(withPlaceholders(read(getClaudeMdPath()))).toBe(GOLDEN_STUB);
      expect(read(getClaudeSkillPath())).toBe(skill);
      ensureClaudeContext();
    }
    removeClaudeContext();
    expect(fs.existsSync(getClaudeMdPath())).toBe(false);
    expect(fs.existsSync(path.dirname(getClaudeSkillPath()))).toBe(false);
  });

  it('appends to the user\'s CLAUDE.md and gives it back unchanged', () => {
    const mine = '# Mine\n\nkeep me\n';
    fs.mkdirSync(path.dirname(getClaudeMdPath()), { recursive: true });
    fs.writeFileSync(getClaudeMdPath(), mine);
    for (let pass = 0; pass < 2; pass++) {
      ensureClaudeContext();
      expect(withPlaceholders(read(getClaudeMdPath()))).toBe(`${mine}\n${GOLDEN_STUB}`);
    }
    removeClaudeContext();
    expect(read(getClaudeMdPath())).toBe(mine);
  });
});

describe('an extra config dir', () => {
  const block = () => readRenderedInstructions()!;
  let dir: string;

  beforeEach(() => {
    dir = path.join(tmp, '.claude-personal');
    fs.mkdirSync(dir);
  });

  it('installs and removes there without touching ~/.claude', () => {
    ensureClaudeContext(dir);
    expect(getClaudeMdPath(dir)).toBe(path.join(dir, 'CLAUDE.md'));
    expect(read(getClaudeSkillPath(dir))).toBe(buildSkillFile(block()));
    expect(fs.existsSync(path.join(tmp, '.claude'))).toBe(false);

    expect(removeClaudeContext(dir)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(['skills']);
    expect(fs.readdirSync(path.join(dir, 'skills'))).toEqual([]);
    expect(fs.existsSync(path.join(tmp, '.claude'))).toBe(false);
  });

  it('is left alone by the default calls', () => {
    ensureClaudeContext();
    removeClaudeContext();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('names its own SKILL.md in the stub', () => {
    ensureClaudeContext(dir);
    const md = read(getClaudeMdPath(dir));
    expect(md).toContain(getClaudeSkillPath(dir));
    expect(md).not.toContain(getClaudeSkillPath());
  });

  it('keeps the full block inline beside a user skill of the same name', () => {
    const theirs = '---\nname: wmux\ndescription: my notes\n---\n\nmine\n';
    fs.mkdirSync(path.dirname(getClaudeSkillPath(dir)), { recursive: true });
    fs.writeFileSync(getClaudeSkillPath(dir), theirs);
    ensureClaudeContext(dir);
    expect(read(getClaudeMdPath(dir))).toContain('## Browser');
    expect(removeClaudeContext(dir)).toBe(true);
    expect(read(getClaudeSkillPath(dir))).toBe(theirs);
  });

  it('replaces a hand-copied block and keeps the text around it', () => {
    fs.writeFileSync(getClaudeMdPath(dir), `# Before\n\n${block().trimEnd()}\n\n# After\n`);
    ensureClaudeContext(dir);
    const md = read(getClaudeMdPath(dir));
    expect(md.match(/<!-- wmux:start/g)).toHaveLength(1);
    expect(md).not.toContain('## Browser');
    expect(md.startsWith('# Before\n\n<!-- wmux:start')).toBe(true);
    expect(md.endsWith('<!-- wmux:end -->\n\n\n# After\n')).toBe(true);
  });

  it('is never created', () => {
    const missing = path.join(tmp, '.claude-gone');
    ensureClaudeContext(missing);
    expect(fs.existsSync(missing)).toBe(false);
    expect(removeClaudeContext(missing)).toBe(true);
  });

  it('does not treat an empty string as the default dir', () => {
    const cwdFile = () => (fs.existsSync('CLAUDE.md') ? read('CLAUDE.md') : null);
    const before = cwdFile();
    ensureClaudeContext('');
    expect(ensureClaudeSkill(block(), '')).toBe(false);
    expect(fs.existsSync(path.join(tmp, '.claude'))).toBe(false);
    expect(cwdFile()).toBe(before);
  });

  it('reports true when there is nothing of wmux\'s to remove', () => {
    expect(removeClaudeContext(dir)).toBe(true);
    fs.writeFileSync(getClaudeMdPath(dir), '# Mine\n');
    expect(removeClaudeContext(dir)).toBe(true);
    expect(read(getClaudeMdPath(dir))).toBe('# Mine\n');
  });

  it('reports false when CLAUDE.md cannot be written, after removing the skill', () => {
    fs.writeFileSync(getClaudeMdPath(dir), '# Mine\n');
    ensureClaudeContext(dir);
    fs.chmodSync(getClaudeMdPath(dir), 0o444);
    try {
      expect(removeClaudeContext(dir)).toBe(false);
      expect(fs.existsSync(getClaudeSkillPath(dir))).toBe(false);
    } finally {
      fs.chmodSync(getClaudeMdPath(dir), 0o644);
    }
  });

  it('still strips CLAUDE.md when the skill half fails, and reports false', () => {
    fs.writeFileSync(getClaudeMdPath(dir), `# Mine\n\n${block()}`);
    // A folder where the file should be: reading it throws.
    fs.mkdirSync(getClaudeSkillPath(dir), { recursive: true });
    expect(removeClaudeContext(dir)).toBe(false);
    expect(read(getClaudeMdPath(dir))).toBe('# Mine\n');
  });
});
