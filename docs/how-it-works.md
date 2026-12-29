# How it works

This page explains how the action analyses pull requests from forks without
exposing the Sonar token. It also explains how this project tests that. The
[security](security.md) page covers what a fork can still influence and how to
harden your setup.

## The two workflows

GitHub starts the Sonar workflow each time the build workflow completes. What
the two do depends on where the change comes from.

### Pull requests from forks

```mermaid
flowchart LR
  pr(["Pull request<br/>from a fork"])
  subgraph build["Build workflow, no secrets"]
    prepare["prepare mode<br/>builds the pull request"]
  end
  artifact[("Artifact<br/>build output<br/>and settings")]
  subgraph sonar["Sonar workflow, Sonar token"]
    analyze["analyze mode<br/>checks the artifact<br/>and runs the scanner"]
  end
  server[("SonarQube Cloud<br/>or Server")]
  checks(["Status and check<br/>on the pull request"])
  pr -- "1" --> prepare
  prepare -- "2" --> artifact
  prepare -. "3. workflow_run" .-> analyze
  analyze -. "4. status" .-> checks
  artifact -- "5" --> analyze
  analyze -- "6" --> server
  server -- "7. check" --> checks
```

1. The pull request starts your build workflow. It runs without the Sonar token.
   For Maven and Gradle, the action runs the build. For other projects, it runs
   after your own build and tests. Then Sonar's own tool works out the analysis
   settings without running the analysis: the Maven or Gradle plugin, the npm
   scanner for a Node project and Sonar's scanner for a project with only a
   `sonar-project.properties`.
2. The action uploads the settings and what the analysis needs as an artifact.
   An artifact is a set of files GitHub keeps with the run. This one holds
   compiled classes, libraries, coverage and test reports. For a Node project,
   it also holds the type declarations from `node_modules`.
3. When the build finishes, GitHub starts your Sonar workflow through
   `workflow_run`. It runs in your repository and has the Sonar token.
4. Once the action finds the build's artifact, it posts a pending status on the
   pull request if the job has `statuses: write`. The status turns to success or
   failure when the analysis ends.
5. The action checks out the pull request and downloads the artifact. It checks
   the artifact's settings against an allowlist.
6. The action runs Sonar's scanner on the sources and the build output. The
   scanner sends the analysis to the server. Nothing from the pull request runs.
7. Sonar posts its check on the pull request as usual.

### Your own pushes and pull requests

```mermaid
flowchart LR
  own(["Push or pull request<br/>from your repository"])
  subgraph trusted["Build workflow, Sonar token"]
    direct["direct mode<br/>builds and analyses"]
  end
  server[("SonarQube Cloud<br/>or Server")]
  marker[("Marker<br/>analysed directly")]
  subgraph sonar["Sonar workflow, Sonar token"]
    analyze["analyze mode<br/>finds the marker<br/>and stops"]
  end
  check(["Check on the<br/>pull request"])
  own -- "1" --> direct
  direct -- "2" --> server
  server -- "3. check" --> check
  direct -- "4" --> marker
  direct -. "5. workflow_run" .-> analyze
  marker -- "6" --> analyze
```

1. The push or pull request starts your build workflow. It has the Sonar token.
2. The action builds and analyses straight away. It works like Sonar's own
   plugins and scanner.
3. On a pull request, Sonar posts its check as usual.
4. The action uploads a small artifact as a marker of the direct analysis.
5. When the build finishes, GitHub starts your Sonar workflow anyway.
6. The action finds the marker and stops. It posts no status.

Dependabot's pull requests run without your Actions secrets, like forks, so they
take the fork path too.

You don't have to pick any of this. The `mode` input defaults to `auto`, which
picks the mode from the event and whether there's a token.

## Settings from the build

On the fork path, the build collects its settings without running the analysis.
It uses simulation mode (`sonar.scanner.internal.dumpToFile`), a feature of
Sonar's plugins for Maven and Gradle, of its npm scanner and of its scanner CLI.
Sonar uses it in its own tests but doesn't document it. So a release could
change it. If it stops working, the build fails with a message that no analysis
settings were written. This project's tests keep up with the latest plugins and
npm scanner, so such a change should show up here first.

The Sonar workflow runs the scanner CLI once in this mode too, to learn which
server the scanner will use. That run goes through a proxy that refuses
connections, so a scanner that ignored the mode would reach no server. If no
server is named, the Sonar workflow analyses nothing.

The npm scanner writes its settings in a format of its own, which the action
converts. Before it writes them, it would ask the server for its version, its
Java and its engine. The action skips all three, so from `@sonar/scan` 5.0.0 on,
the npm scanner needs no server at all. Older versions still download the engine
first.

pysonar, Sonar's scanner for Python, has no simulation mode. Like the other
scanners, it starts Sonar's engine with Java and passes it every setting as
JSON. So the action has it start Node in place of Java, with a script that saves
those settings and exits. The action names no server, so pysonar 1.8.0 and later
contact none. Older releases download the engine first, which fails without a
token. How pysonar passes the settings isn't documented either, but every Sonar
scanner passes them the same way.

## What the Sonar workflow does

It never runs Maven, Gradle, npm, pysonar or a wrapper script. It checks out the
pull request, unpacks the artifact and runs Sonar's scanner. The scanner reads
the pull request's files but never runs them. Most of its work happens in
Sonar's engine, which the scanner downloads from the server. The engine runs one
analyzer per language.

### The checkout

If the workspace is empty, the action checks out the pull request itself,
without ever writing the GitHub token to disk. `origin` points at your
repository, because that's where Sonar looks for the base branch. The pull
request's commit comes from your repository too. GitHub keeps a copy of every
pull request's head there. The action never contacts the fork. At the end of the
job, the action deletes its checkout, so the pull request's code doesn't stay on
a self-hosted runner.

If a step before the action already checked out, the action uses that checkout
and leaves it in place. It checks that the checkout is at the analysed commit,
with full history and no stored credentials. `origin` must be your repository.
The workspace must hold nothing the commit doesn't have.

Then the action removes two kinds of files the scanner would otherwise trust:

- Links that lead outside the checkout, because the scanner follows them. A link
  to `/proc/self` would get the scanner's own environment indexed and sent to
  Sonar. That environment holds the token. A link could hide behind a file name
  that isn't valid UTF-8, so the action refuses such names.
- `sonar-project.properties` files, because the scanner would read them as
  configuration.

### The artifact

The action refuses an artifact that holds links, special files or file names
that aren't valid UTF-8. It unpacks the build output next to the sources. It
never writes over an existing file or through a link. It adds only two kinds of
files to the source directories:

- the report files that the analysis settings point to;
- type information in `node_modules`: declarations, `package.json` and
  `tsconfig` files.

The analyzers read the type information only to learn the types the code uses.
By default, Sonar's JavaScript analyzer reports no issues in it: it skips
`node_modules` and `.d.ts` files.

Through a link or a report setting, a fork can still add files that Sonar
analyses as part of its code. That only changes its own pull request's results,
as committing those files would.

The action also recreates the links a Node project had in `node_modules`. It
only recreates links that sit in a `node_modules` directory and lead to a
directory in the checkout, never into `.git`. A fork could commit links like
these itself.

### The settings

The build's settings go through the same
[allowlist](#what-the-fork-path-carries) again. Every path in them must lead
inside the checkout or into the action's private home. That's where the action
puts libraries from the build's home directory, such as Maven's `~/.m2`. Jars
from the build's Android SDK go there too. Sonar needs `android.jar` to know
Android's own types. The action also drops any value the scanner might read
differently from how it was checked. The main example is a `${…}` placeholder:
the scanner expands those, so `${env.SONAR_TOKEN}` would turn into the token.
Quotes, control characters, path patterns and stray spaces are dropped for the
same reason.

One setting keeps its pattern: `sonar.python.xunit.reportPath`. Sonar reads it
as a single pattern, so a list of files can't replace it. The pattern must be
relative and can't contain `..`. Sonar only looks for matches in the module's
own directory, where a fork could commit any file itself.

The action works out the modules the same way the engine does. Each module needs
its own base directory inside the checkout.

Some settings matter for safety. The action always sets those itself. The
artifact can't change them:

- the project key and the organization;
- the analysed commit;
- the working directory;
- which languages are analysed;
- the [features that stay off](security.md#what-stays-off-on-the-fork-path).

The project key and the organization come only from the inputs. A pull request
from a fork controls its build's settings. Taking these two from them would let
it choose where your token sends the analysis.

### The analyzers

On the fork path, only the analyzers of the
[tested languages](../README.md#languages-on-pull-requests-from-forks) run. The
engine loads most analyzers only once it finds a file of their language. It runs
each analyzer only on those files. So the action asks the server which languages
it knows. To learn which server the scanner will use, the action first runs the
scanner in simulation mode, the way the build collects its settings. The scanner
writes the settings it resolved and stops before it contacts a server. For each
language that isn't tested, the action sets `sonar.lang.patterns.<language>` to
a pattern no file can match. Files of those languages are still indexed, but
without a language. Their analyzers never load in the job that has the token.
`sonar.lang.patterns.<language>` replaces the language's own file suffixes and
patterns. So the build can still carry those, but they can't turn a language
back on. A server's settings could make the engine load every analyzer from the
start. So the Sonar workflow also sets `sonar.plugins.loadAll` to `false` for
SonarQube Cloud and `sonar.plugins.downloadOnlyRequired` to `true` for
SonarQube.

Without the server's list, the action can't know which languages to turn off. So
if it can't get the list, it stops without analysing. All this relies on how the
engine behaves. A new engine could change that. This project's tests check it
against the engines of SonarQube Cloud and SonarQube. See
[how it's tested](#how-its-tested).

Sonar's plugin for infrastructure as code (`iac`) always loads. It finds some
YAML and JSON files by their content: CloudFormation templates, Ansible
playbooks, Azure Pipelines files and ARM templates. The sample projects hold one
of each, so these are tested languages like the others.

The analyzers of the tested languages only read the project's files. They never
run them. The sample projects check this on every change, against SonarQube
Cloud's analyzers. Their analyses run among traps: fake programs and
booby-trapped project files. A trap fails the run if an analyzer starts one of
those programs or loads one of those files. Any program an analysis starts must
also be on a list of known ones. See [how it's tested](#how-its-tested).

The JavaScript analyzer got a closer look, because JavaScript projects hold a
lot of configuration that is code. A project that tried every way to get its own
code run showed that the analyzer uses its own Node.js and TypeScript. It ran
none of the project's configuration files (ESLint, Babel, TypeScript and others)
and loaded no code from its `node_modules`. It only read `tsconfig` files and
type declarations as data.

The Python analyzer brings the types of Python's standard library and of common
packages. It never reads a virtual environment or installed packages, so pull
requests from forks get the same types as your own. It reads every
`pyproject.toml` and `setup.py` in the project to learn where the packages
start. It parses `setup.py` as code, but never runs it.

Sonar starts programs of its own to analyse some languages. One handles shell
scripts, PowerShell, Groovy, R, Gosu, DataWeave, PostgreSQL and Mule
applications. Scala, Ruby and Apex each have their own. Another handles Helm
charts. Like the JavaScript analyzer's Node.js, they run among the traps on
every change.

Analyzers of other languages haven't been checked. Some might start other
programs. If you turn their language on with `build-arguments`, the action
guarantees nothing for them.

### The scanner

The scanner runs in an empty directory of its own. Its environment doesn't hold
the action's inputs, the runner's own tokens or variables like `GITHUB_ENV`.

### The sandbox

The checks above keep the pull request's code from running. The sandbox is there
in case one of them misses something, for example after an update of Sonar's
engine. Code that runs in it finds no token and can't reach the network.

[Bubblewrap](https://github.com/containers/bubblewrap) creates the sandbox. It
uses the Linux kernel's namespaces, as containers do. In the sandbox, the
scanner sees only the system's programs, the checkout and the action's own
temporary files. It sees no other process of the runner. The checkout is
read-only.

```mermaid
flowchart LR
  subgraph sandbox["Sandbox, no token, no network"]
    scanner["Sonar's scanner<br/>and engine"]
  end
  proxy["Proxy in the action<br/>checks each request<br/>and adds the token"]
  server[("SonarQube Cloud<br/>or Server")]
  scanner -- "socket" --> proxy
  proxy --> server
```

The only way out is a proxy that runs in the action itself. It passes on only
what an analysis of this commit needs:

- **Reads:** the proxy has a list of the addresses that Sonar's engine reads. A
  request that names another project, organization or pull request is refused. A
  new engine may need a new address. The proxy passes on a read it doesn't know
  only if it's among the scanner's own addresses and names this project. The log
  shows it.
- **Writes:** the proxy accepts the few that an analysis makes. It checks that
  they name this project and this pull request or branch. It accepts one report.
- **The report:** it says itself which project and pull request it belongs to.
  So the proxy opens the report, checks these fields and packs it again.
- **The architecture data:** Sonar collects it for some languages. The scanner
  sends it as one file to a storage server that Sonar names. The proxy accepts
  one such file, for this analysis only. It can't check what the file says.

Sonar can also ask the scanner to collect more data for other tools of its own.
The proxy tells the scanner that this is off.

The token goes only to your Sonar server. It never goes to the servers that
Sonar's plugins and engine download from.

The sandbox doesn't make a fork's results more trustworthy. A fork
[controls its own analysis](security.md#what-a-fork-can-still-influence) anyway.
The sandbox also doesn't protect against a flaw in the Linux kernel.

The [`sandbox` input](configuration.md#the-sandbox) says when the action uses
it. Without the sandbox, the scanner's environment holds the Sonar token. The
action decides before it reads anything from the pull request, so a pull request
can't turn the sandbox off.

## What the fork path carries

The build only passes on the settings an analysis needs, picked by name:

- the project's structure: modules, sources, tests, binaries and libraries;
- the paths of reports: coverage, tests and external issues;
- per-language settings;
- exclusions.

It adds settings itself in two cases:

- Sonar reads some reports from a default place even when no setting names them.
  If such a report exists and the build doesn't set another, the action names
  it, so the Sonar workflow gets it too. It does this for Python's coverage and
  test reports and for Ruby's coverage.
- In a project with `sonar.modules`, a module can inherit a path like
  `sonar.sources=src`. Sonar looks for it in the module's own directory. The
  action writes such a path out for each module, so the Sonar workflow looks in
  the same place. A module that doesn't have the file or directory can get an
  empty setting, which stops it from using its parent's.

Everything else stays behind:

- the server, the token, the project key and the organization;
- scanner and branch settings;
- anything that would start a program, like a JDBC driver or Node.js;
- `sonar.lang.patterns.*`, which turns languages on and off. The Sonar workflow
  sets its own, see [the analyzers](#the-analyzers).

Reports are recognised by their name (`…reportPaths` and similar), so a report
from a tool Sonar adds later works without a new release of this action. The
action checks settings ending in `Paths` one entry at a time. That assumes the
scanner reads them as lists, which every documented one does.

The filtering tells you about two things:

- _The analysis of pull requests leaves out these settings_ is a warning from
  the build when it leaves something behind. If the analysis needs it, pass it
  with `build-arguments` in the Sonar workflow. That's your own configuration,
  so it's trusted.
- _Dropped settings a build never ships_ is a line in the Sonar workflow's log
  when the artifact holds a setting no build would produce. Either someone
  tampered with the artifact or the two workflows run different versions of the
  action. One warning counts everything the analysis left out. The job summary
  lists it.

## How it's tested

Sonar updates its scanner and engine on its own schedule. SonarQube Cloud uses a
new engine as soon as Sonar releases it, with no change on your side. Some of
these updates matter for safety. Dependency analysis, build-system
autoconfiguration and the engine's habit of running `dotnet` to collect
analytics all came in updates like these.

So this project tests against the real scanner and engines on every pull request
and once a week. It uses each
[scanner CLI it's tested with](configuration.md#the-scanner-cli) and the engines
that SonarQube Cloud and the latest SonarQube Community Build currently serve.
The tests check that:

- the scanner reads settings exactly as the action checked them;
- the engine builds the same modules as the action;
- no part of the engine beyond the reviewed ones can start a program.

For [turning languages off](#the-analyzers), they also check that:

- a language's `sonar.lang.patterns` setting replaces its own file suffixes and
  patterns;
- the pattern that turns a language off matches no file;
- the engine loads analyzers only for the languages it finds.

The analyses of the sample projects also set traps. These analyses run against
SonarQube Cloud only. Before the Sonar workflow analyses them, it puts fakes of
these programs on the `PATH`:

- the build tools of Maven, Gradle, Node, Python, Go, Rust, Scala and Ruby;
- Java, which the Maven and Gradle wrappers need;
- `wget` and `curl`;
- `docker`, `podman`, `kubectl` and `helm`;
- the tools of Terraform, Ansible, AWS, Azure, shell scripts and PowerShell:
  `terraform`, `tofu`, `ansible`, `ansible-playbook`, `ansible-lint`,
  `cfn-lint`, `aws`, `az`, `bicep`, `shellcheck`, `pwsh` and `powershell`;
- the tools of Groovy, Scala, Ruby, Apex, R, SQL databases, COBOL and Flex:
  `groovy`, `scala`, `scalac`, `ruby`, `sf`, `R`, `Rscript`, `psql`, `sqlplus`,
  `sqlcmd`, `cobc` and `mxmlc`;
- `dotnet`, except in the scanner's own directory. SonarQube Cloud's engine runs
  it there to collect analytics.

Each fake fails the run if anything starts it. The scanner runs in the sandbox,
which has the fakes too. The sample projects add traps of their own: Gradle
settings, Node configuration files, Node packages, a Python `setup.py`, a pytest
`conftest.py`, a Ruby `Gemfile` and an RSpec `spec_helper.rb`. These fail the
run if the analysis ever loads them.

The fakes only catch programs known by name, so the Linux kernel also records
every program that starts in the sandbox, at any depth. A separate job without
the token compares them with the programs the scanner, the engine and the
analyzers are known to start. Any other program fails the run. A container
started anywhere on the machine during the analysis fails it too. The record
only shows which programs start, not what a program does once it runs.

The scanner CLI decides how Java and the engine start, so each tested CLI
analyses every sample project under these traps. Only the default CLI's results
are compared with the direct analysis. One of the other CLIs runs on Ubuntu
24.04, where the action has to install Bubblewrap itself.

One sample project also holds a PHP file with a known issue. It checks that
untested languages stay off on the fork path. The direct analysis must report
the issue, but the fork path must not analyse the file.

The action's own tests are checked too. Stryker changes the action's code one
small piece at a time and runs the tests after each change. A change can drop a
check or flip a condition. If no test fails, that code could break unnoticed. A
check lists such code when a pull request adds or changes it. Whether it needs a
test is up to the maintainer.

Older SonarQube Server versions and commercial editions aren't tested. Neither
are plugins that an admin adds to a SonarQube Server. A plugin with a language
of its own stays off like any untested language. But a plugin that adds rules to
a tested language still runs in the Sonar workflow. So does a plugin that runs
whatever the language.
