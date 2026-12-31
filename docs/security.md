# Security

Code in a pull request from a fork hasn't been reviewed, so GitHub builds it
without your secrets. This action keeps it that way. The build runs without the
Sonar token. A build can read anything in its job, so the action refuses to
prepare when you pass it the token. The Sonar workflow has the token but never
runs anything from the pull request.

Everything the Sonar workflow gets from the pull request could be hostile: the
files in the checkout and the artifact the pull request's build left behind. So
the Sonar workflow checks all of it before the scanner runs:

- it removes links that lead out of the checkout;
- it keeps only the build settings that are on an allowlist;
- it turns off the analyzers of languages this action isn't tested with.

Then the scanner runs in a [sandbox](how-it-works.md#the-sandbox) without the
token and without a network. The sandbox protects the token if one of the checks
misses something.

[How it works](how-it-works.md#what-the-sonar-workflow-does) explains each check
and how this project tests it against Sonar's real scanner.

This page covers what stays off on the fork path, what a fork can still
influence and how to harden your setup.

## What stays off on the fork path

Two Sonar features work by running the project's own build tools. On the fork
path, those tools come from the pull request, so the Sonar workflow always turns
the features off:

- **Dependency analysis** (SCA, part of Sonar's Advanced Security) runs `mvnw`,
  `gradlew` or `npm` to list dependencies. Pull requests from forks don't get
  it. Your own pushes and pull requests still do, because the build analyses
  them directly. For pull requests from forks, GitHub's
  [dependency review action](https://github.com/actions/dependency-review-action)
  can check dependencies without any secrets.
- **Build-system autoconfiguration** is part of the engine of both SonarQube
  Cloud and SonarQube. It can run `mvnw`, the project's Gradle build or, on
  SonarQube Cloud, `dotnet build` to configure the project.

Don't turn either back on with `build-arguments` in the Sonar workflow, for
example with `-Dsonar.sca.enabled=true`. That would run the pull request's build
tools next to the scanner, and the sandbox should be a second line of defence
rather than the only one.

## What a fork can still influence

A fork controls its own pull request's code and build, so it also controls that
pull request's analysis. It can fake coverage and test results, exclude files,
ignore issues or skip the analysis. Nothing will show it. It can't affect other
pull requests or your branches. So take a fork's Sonar result as information
about the pull request, not as a review of it.

## Hardening your setup

- Don't build pull requests from forks on self-hosted runners that also run the
  Sonar workflow. A fork's build could leave something behind on the machine,
  such as tampered tools or a tampered Sonar cache. GitHub
  [advises against self-hosted runners for public repositories](https://docs.github.com/en/actions/reference/security/secure-use#hardening-for-self-hosted-runners)
  anyway.
- Pin the action to a commit SHA.
- Set `sandbox: true` in the Sonar workflow. The analysis then fails if the
  [sandbox](configuration.md#the-sandbox) doesn't work. By default, the scanner
  runs without it in that case and the action only warns.
- Leave `scanner-version` empty or set one of the
  [tested versions](configuration.md#the-scanner-cli). The action checks any
  version's signature, but only the tested ones are known to read the analysis
  settings as the action expects and to start only the programs it allows.
- Give the Sonar job only the permissions from the
  [setup](../README.md#3-add-the-sonar-workflow). Don't add other secrets to it.
  Only add the steps the [recipes](configuration.md#recipes) show.
- Don't restore any cache in the Sonar job, not even the Sonar scanner's.
  Restoring a cache can write files anywhere in the job, before anything checks
  them. Builds on your main branch can save cache entries, so a compromised
  dependency there could plant files for the job that holds the token.
  [Cacheract](https://adnanthekhan.com/2024/12/21/cacheract-the-monster-in-your-build-cache/)
  shows how. With `cache-mode: none` on the Sonar job, as in the setup, no step
  can read a cache.
  [By default](https://github.blog/changelog/2026-06-26-read-only-actions-cache-for-untrusted-triggers/),
  GitHub already stops `workflow_run` jobs that follow a fork's pull request
  from writing the default branch's cache, so they can't poison later builds
  either.
- Keep the Sonar token away from builds of pull requests from forks and from
  Dependabot. GitHub already withholds it from both. Don't undo that:
  - in a private repository, leave _Send secrets to workflows from pull
    requests_ off (Settings → Actions → General, under _Fork pull request
    workflows_);
  - don't add `SONAR_TOKEN` to your Dependabot secrets.
- Use a dedicated Sonar token, as the [setup](../README.md#setup) describes.
- If you want an extra layer, require approval before workflows from outside
  contributors run (Settings → Actions → General). It's optional: the action
  keeps the token safe without it.

If you check out the code yourself in the Sonar workflow, CodeQL may flag your
checkout step with `actions/untrusted-checkout`. It warns about pull request
code checked out in a job with secrets. Nothing in that job runs the checked-out
code, so you can dismiss the alert. Just make sure any step you add doesn't run
it either.

## v1

v1 runs Maven or Gradle on the pull request's checkout in the job that holds the
Sonar token, so a fork's code can run with the token. Until June 2026, that code
could also save entries in your default branch's Actions cache. Later builds on
that branch restored those entries. That let the fork's code into builds that
run with your secrets.

v1 gets no more fixes, so plan the move to v2 now. If v1 has analysed pull
requests from forks, also rotate your Sonar token and delete your repository's
Actions caches as a precaution. Your repository's **Actions** tab lists them
under **Caches** in its sidebar. Delete each one there or all at once with
`gh cache delete --all`.

## Reporting a vulnerability

See [SECURITY.md](../SECURITY.md).
