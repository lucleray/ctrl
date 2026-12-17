// ctrl's own skill (src/main/skill.ts): its managed copy, refreshed when the bundled one changes, and the
// cleanup of the read-session skill it used to ship.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { before, describe, test } from "node:test"
import { load, tmpDir } from "./helpers.mjs"

const tmp = tmpDir("ctrl-skill-test-")
let lib

before(async () => {
  ;[lib] = await load(tmp, "src/main/skill.ts")
})

let n = 0
/** A bundled source and an empty skills folder (CTRL_SKILLS_DIR), fresh for each test. */
const setup = () => {
  const root = join(tmp, `case-${++n}`)
  const source = join(root, "bundled/ctrl")
  const dir = join(root, "skills")
  mkdirSync(source, { recursive: true })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(source, "SKILL.md"), "---\nname: ctrl\n---\nv1\n")
  process.env.CTRL_SKILLS_DIR = dir
  return { source, dir }
}

describe("Skill", () => {
  test("missing, installed with its extra files, outdated once the bundled copy changes", () => {
    const { source, dir } = setup()
    const skill = new lib.Skill(source, "ctrl", () => ({ ".ctrl-cli": "/x/ctrl\n" }))
    assert.equal(skill.current.state, "missing")
    skill.install()
    assert.equal(skill.current.state, "installed")
    assert.equal(readFileSync(join(dir, "ctrl/.ctrl-cli"), "utf8"), "/x/ctrl\n")
    writeFileSync(join(source, "SKILL.md"), "---\nname: ctrl\n---\nv2\n")
    assert.equal(new lib.Skill(source, "ctrl").current.state, "outdated")
  })

  test("a copy ctrl didn't make is external and never overwritten", () => {
    const { source, dir } = setup()
    mkdirSync(join(dir, "ctrl"))
    writeFileSync(join(dir, "ctrl/SKILL.md"), "mine")
    const skill = new lib.Skill(source, "ctrl")
    assert.equal(skill.current.state, "external")
    assert.throws(() => skill.install())
    assert.equal(readFileSync(join(dir, "ctrl/SKILL.md"), "utf8"), "mine")
  })
})

describe("removeRetiredSkill", () => {
  test("removes ctrl's old copy, keeps one ctrl didn't make and links", () => {
    const { dir } = setup()
    mkdirSync(join(dir, "read-session"))
    writeFileSync(join(dir, "read-session/.ctrl-skill"), "hash\n")
    assert.equal(lib.removeRetiredSkill("read-session"), true)
    assert.equal(existsSync(join(dir, "read-session")), false)
    assert.equal(lib.removeRetiredSkill("read-session"), false)

    mkdirSync(join(dir, "mine"))
    writeFileSync(join(dir, "mine/SKILL.md"), "mine")
    assert.equal(lib.removeRetiredSkill("mine"), false)
    assert.equal(existsSync(join(dir, "mine/SKILL.md")), true)

    const target = join(dir, "..", "linked")
    mkdirSync(target)
    writeFileSync(join(target, ".ctrl-skill"), "hash\n")
    symlinkSync(target, join(dir, "link"))
    assert.equal(lib.removeRetiredSkill("link"), false)
    assert.equal(existsSync(join(target, ".ctrl-skill")), true)
  })
})
