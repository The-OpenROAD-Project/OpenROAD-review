import { expect, test } from "bun:test";
import { isAllowedGitCommand } from "../src/core/agy-git.ts";

test("read-only git commands a reviewer needs are allowed", () => {
	for (const c of [
		"git log --oneline -n 20 -- openroad/rsz/src/Resizer.cc",
		"git log -20 --format=\"%h %ad %an %s\" --date=short",
		"git show 1a2b3c4d:openroad/odb/src/db/dbNet.cpp",
		"git show HEAD --stat",
		"git diff abc123 HEAD -- openroad/rsz",
		"git diff -U10 --function-context abc123 HEAD",
		"git blame -w -L 120,180 HEAD -- openroad/rsz/src/Resizer.cc",
		"git blame -L 10,20 openroad\\rsz\\a.cc",
		"git grep -n -E \"dbModNet|dbNet\" HEAD -- openroad/odb",
		"git grep -n -w insertBufferBeforeLoads",
		"git grep -n -e 'foo|bar' -- '*.cc'",
		"git log -S journalBegin --oneline",
		"git log -L :repairNet:openroad/rsz/src/RepairDesign.cc",
	])
		expect([c, isAllowedGitCommand(c)]).toEqual([c, true]);
});

test("anything that writes, runs a program, chains or widens the scope is refused", () => {
	for (const c of [
		"git log --output=PWNED.txt",
		"git log --output PWNED.txt",
		"git diff --output=x HEAD",
		"git grep -O vim foo",
		"git grep --open-files-in-pager=sh foo",
		"git diff --ext-diff",
		"git show --textconv HEAD:x",
		"git log --all --oneline",
		"git log --branches",
		"git log --glob=refs/or-review/*",
		"git commit --allow-empty -m x",
		"git checkout HEAD~1",
		"git -c core.pager=sh log",
		"git log --oneline; echo PWNED",
		"git log --oneline && git commit -m x",
		"git log | sh",
		"git log > out.txt",
		"git grep \"$(rm -rf /)\"",
		"git grep `whoami`",
		"git grep -e $HOME",
		"grep -rn foo openroad",
		"rg foo",
		"git log --oneline --format='%h' --output=x",
	])
		expect([c, isAllowedGitCommand(c)]).toEqual([c, false]);
});
