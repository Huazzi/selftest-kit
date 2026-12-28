import { Command } from "commander";
import { expect, it, vi } from "vitest";

// Import the real command tree without running the CLI on Vitest's arguments.
const parse = vi.spyOn(Command.prototype, "parseAsync").mockResolvedValue(new Command());
const { buildProgram } = await import("../src/cli.js").finally(() => parse.mockRestore());

it("shows Chinese help for the root command and inherited options", () => {
  const program = buildProgram();
  const help = program.helpInformation();
  expect(help).toContain("用法 selftest [options] [command]");
  expect(help).toMatch(/-V, --version +输出版本号/);
  expect(help).toMatch(/help \[command\] +查看指定命令的帮助/);
  expect(help).toMatch(/init \[options\] +初始化自测工作区/);
  const ui = program.commands.find(cmd => cmd.name() === "ui")!.helpInformation();
  expect(ui).toMatch(/-h, --help +显示帮助信息/);
  expect(ui).toContain('默认值为"4318"');
});

it("documents every command, option and positional argument in Chinese", () => {
  function check(cmd: Command) {
    const helper = cmd.createHelp();
    expect(cmd.description(), cmd.name()).toMatch(/\p{Script=Han}/u);
    for (const option of helper.visibleOptions(cmd)) {
      expect(option.description, cmd.name() + " " + option.flags).toMatch(/\p{Script=Han}/u);
    }
    for (const arg of cmd.registeredArguments) {
      expect(arg.description, arg.name()).toMatch(/\p{Script=Han}/u);
    }
    expect(cmd.helpInformation()).not.toMatch(/^(Usage|Options|Commands|Arguments):|\(default:|display help for command/m);
    cmd.commands.forEach(check);
  }
  check(buildProgram());
});
