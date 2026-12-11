import { exec, type ExecOptions } from '@actions/exec'

// exec splits its first argument at spaces, so a path with a space would run another program. Double
// quotes keep the path whole with its backslashes. Inside them, \" stands for a double quote.
export async function runProgram(
  path: string,
  args: string[],
  options: ExecOptions
): Promise<number> {
  const escaped = path.replaceAll('"', String.raw`\"`)
  return exec(`"${escaped}"`, args, options)
}
