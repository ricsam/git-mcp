# git-mcp Helm chart

Self-hosted Git service with role-based access control: users and groups with namespaces, private, internal and public repositories, invitations, merge requests and pull requests with reviews, git over HTTPS and SSH, and an MCP server for AI agents. One pod, one volume.

## Install

```sh
helm repo add git-mcp https://git-mcp-charts.r5d.app
helm install git-mcp git-mcp/git-mcp --version 0.3.0 --namespace git-mcp --create-namespace \
  --set baseUrl=https://git.example.com \
  --set persistence.storageClass=<class> \
  --set ingress.enabled=true --set 'ingress.hosts[0].host=git.example.com'
```

Then read the setup token and open `baseUrl/setup` to create the first administrator:

```sh
kubectl -n git-mcp get secret git-mcp -o jsonpath='{.data.SETUP_TOKEN}' | base64 -d; echo
```

Single sign-on is configured in the web app under Administration → Authentication, with the callback URL `baseUrl/api/auth/oidc/callback`.

**Git over HTTPS** uses the Ingress: `https://git.example.com/<owner>/<repo>.git`, with a personal access token as the password. Pushes are single large requests: raise your ingress controller's request body limit (for ingress-nginx `nginx.ingress.kubernetes.io/proxy-body-size: "0"` or a size) and timeouts, and note that some CDNs cap request bodies (Cloudflare: 100 MB); SSH has no such limit.

**Git over SSH** listens on port 2222 in the pod and is exposed by a separate Service (`<release>-ssh`). It is a ClusterIP Service by default, reachable only inside the cluster; to offer SSH to people, make it a `LoadBalancer` or `NodePort`, or forward TCP to it from your ingress controller, and set `ssh.publicHost`/`ssh.publicPort` to the address people connect to (shown in clone URLs). Set `ssh.enabled=false` to offer HTTPS only. The SSH host keys are generated on first start and kept on the data volume.

The full user manual (installation, configuration, exposing SSH, backups and restores, upgrades, troubleshooting, administration and usage guides) is at https://git-mcp.mintlify.site.

## Values

| Key | Default | Description |
| --- | --- | --- |
| `baseUrl` | `""` (required) | Public origin, no path. HTTPS clone URLs and OAuth callbacks derive from it. |
| `image.repository` | `ghcr.io/ricsam/git-mcp` | |
| `image.tag` | `""` → chart `appVersion` | Pin e.g. `sha-abc1234` or `main` for unreleased builds. |
| `image.pullPolicy` | `IfNotPresent` | |
| `imagePullSecrets` | `[]` | Only for a private mirror: the image `ghcr.io/ricsam/git-mcp` is public. |
| `secrets.existingSecret` | `""` | Use your own Secret instead of the generated one. |
| `secrets.keys.encryptionKey` | `SETTINGS_ENCRYPTION_KEY` | Key in the Secret: base64 of 32 bytes. |
| `secrets.keys.setupToken` | `SETUP_TOKEN` | Key in the Secret (optional). |
| `secrets.keep` | `true` | Generated Secret survives `helm uninstall`. |
| `secrets.generateSetupToken` | `true` | Generated Secret includes a setup claim token. |
| `config.trustProxy` | `true` | Trust `X-Forwarded-For`: `true` = one proxy hop (the ingress), or the number of trusted proxies in front of the pod (e.g. `2` behind a CDN plus the ingress). The client address is read that many entries from the right, so client-supplied entries are ignored. Set `false` if pods are reachable without the ingress. |
| `ssh.enabled` | `true` | Run the SSH server and create the SSH Service. |
| `ssh.containerPort` | `2222` | Port the SSH server listens on in the pod. |
| `ssh.publicHost` | `""` → `baseUrl`'s host | Host in SSH clone URLs. |
| `ssh.publicPort` | `null` → `ssh.service.port` | Port in SSH clone URLs (22 gives `git@host:owner/repo.git`). |
| `ssh.user` | `git` | User name in SSH clone URLs (any name is accepted). |
| `ssh.service.type` | `ClusterIP` | `ClusterIP`, `NodePort` or `LoadBalancer`. |
| `ssh.service.port` | `22` | Service port. |
| `ssh.service.nodePort` | `null` | Fixed node port for `NodePort`. |
| `ssh.service.annotations`, `loadBalancerIP`, `loadBalancerSourceRanges`, `externalTrafficPolicy` | | Standard Service settings for load balancers. |
| `extraEnv` | `[]` | Extra container env vars. |
| `service.type` / `service.port` | `ClusterIP` / `80` | The HTTP Service. |
| `ingress.enabled` | `false` | |
| `ingress.className`, `annotations`, `hosts`, `tls` | | Standard Ingress settings; `hosts[].paths` defaults to `/` Prefix. |
| `persistence.existingClaim` | `""` | Use an existing PVC. |
| `persistence.size` | `20Gi` | Repositories, database and SSH host keys. |
| `persistence.storageClass` | `""` | Empty = cluster default. **Set it explicitly on clusters with several default classes.** |
| `persistence.accessMode` | `ReadWriteOnce` | |
| `persistence.annotations` | `{}` | |
| `persistence.keep` | `true` | Created PVC survives `helm uninstall`. |
| `networkPolicy.enabled` | `false` | Restrict ingress to the HTTP port from `networkPolicy.ingressFrom` peers and the SSH port from `networkPolicy.sshFrom` peers (all when empty). |
| `networkPolicy.egress` | `[]` | When set, also restricts egress to these rules (OIDC/HTTPS must stay reachable). |
| `resources` | 100m/256Mi requests, 2Gi limit | Git operations on large repositories need memory. |
| `terminationGracePeriodSeconds` | `60` | Pushes in progress get up to 30 s to finish when the pod stops. |
| `nodeSelector`, `tolerations`, `affinity`, `podAnnotations`, `podLabels` | | |
| `podSecurityContext`, `securityContext` | restricted, uid 1000, read-only root FS | |
| `probes.liveness`, `probes.readiness` | | Timings for `/healthz` and `/readyz`. |

## Secret handling

Without `secrets.existingSecret` the chart creates a Secret named after the release (`git-mcp` for a release named `git-mcp`, otherwise `<release>-git-mcp`) with a random encryption key and setup token on the first install. Upgrades read the live Secret (`lookup`) and keep its values, and a chart upgrade that changes nothing about the pod does not restart it. `helm template` and `--dry-run` cannot see the cluster and render fresh random values; use `helm install/upgrade` (or `existingSecret`) with GitOps tools that render offline, such as Argo CD.

## Upgrades and backups

Upgrades replace the pod (`Recreate`, a short interruption); database migrations run on start and cannot be undone, so take a backup first. The volume holds the database (`git-mcp.sqlite`), the repositories (`repos/`) and the SSH host keys (`ssh/`). Back up the volume **and** the Secret together: stored single sign-on secrets can only be read with its encryption key. The simplest consistent backup stops the pod, so that no push or merge is half done:

```sh
kubectl -n git-mcp scale deploy/git-mcp --replicas=0
# copy the volume (a volume snapshot, or a helper pod that mounts the PVC and archives /data)
kubectl -n git-mcp scale deploy/git-mcp --replicas=1
kubectl -n git-mcp get secret git-mcp -o yaml > git-mcp-secret.yaml
```

Never run two pods against one volume.
