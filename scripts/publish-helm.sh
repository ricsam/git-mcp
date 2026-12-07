#!/usr/bin/env bash
# Builds the complete Helm repository for R2 in $HELM_REPO_DIR.
# Runs in GitHub Actions with a repository-scoped GH_TOKEN and Helm 3 available.
#
# GitHub Releases (tags helm-git-mcp-<version>) are the durable archive of every published chart:
# a new chart version is packaged once and attached to a new release; already published versions are
# restored byte for byte, and a changed chart without a version bump fails the run.
set -euo pipefail
: "${GITHUB_REPOSITORY:?Required}"
: "${GITHUB_SHA:?Required}"
: "${HELM_REPO_DIR:?Set an empty output directory}"
: "${HELM_REPO_URL:?Public Helm repository URL}"
if [ -e "$HELM_REPO_DIR" ]; then
  echo 'Output directory already exists; refusing to overwrite it.' >&2
  exit 1
fi
mkdir -p "$HELM_REPO_DIR"

chart=charts/git-mcp
version=$(helm show chart "$chart" | sed -n 's/^version: //p')
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] || { echo 'Unsupported chart version'; exit 1; }
tag="helm-git-mcp-$version"
package="git-mcp-$version.tgz"

# Restore every published chart version from its release.
gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" \
  --jq '.[] | select(.draft == false) | .tag_name' > "$HELM_REPO_DIR/release-tags.txt"
while IFS= read -r previous; do
  if [[ "$previous" == helm-git-mcp-* ]]; then
    gh release download "$previous" --repo "$GITHUB_REPOSITORY" --pattern 'git-mcp-*.tgz' --dir "$HELM_REPO_DIR"
  fi
done < "$HELM_REPO_DIR/release-tags.txt"
rm "$HELM_REPO_DIR/release-tags.txt"

mkdir "$HELM_REPO_DIR/candidate"
helm package "$chart" --destination "$HELM_REPO_DIR/candidate" > /dev/null
if [ -f "$HELM_REPO_DIR/$package" ]; then
  # Packaging timestamps differ between runs: compare file contents, and never replace a published version.
  python3 - "$HELM_REPO_DIR/$package" "$HELM_REPO_DIR/candidate/$package" <<'PY'
import sys, tarfile

def contents(path):
    with tarfile.open(path) as archive:
        return {item.name: archive.extractfile(item).read() for item in archive.getmembers() if item.isfile()}

if contents(sys.argv[1]) != contents(sys.argv[2]):
    sys.exit('Chart content changed without a version bump. Update version in charts/git-mcp/Chart.yaml.')
PY
  echo "Chart $version is already published; restored its archived bytes."
else
  gh release create "$tag" "$HELM_REPO_DIR/candidate/$package" \
    --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" --latest=false \
    --title "Helm chart $version" \
    --notes "git-mcp Helm chart $version. Repository: $HELM_REPO_URL (helm repo add git-mcp $HELM_REPO_URL). Back up the data volume and the chart's Secret before upgrading; never roll back only the image across a database migration."
  mv "$HELM_REPO_DIR/candidate/$package" "$HELM_REPO_DIR/$package"
  echo "Archived new chart $version in release $tag."
fi
rm -r "$HELM_REPO_DIR/candidate"

compgen -G "$HELM_REPO_DIR/git-mcp-*.tgz" > /dev/null || { echo 'No archived charts found'; exit 1; }
helm repo index "$HELM_REPO_DIR" --url "$HELM_REPO_URL"
cp scripts/helm-repository.html "$HELM_REPO_DIR/index.html"
# Publish with scripts/upload-helm-r2.py only after all archive checks succeed.
