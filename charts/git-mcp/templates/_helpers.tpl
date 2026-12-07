{{- define "git-mcp.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "git-mcp.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "git-mcp.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | quote }}
{{ include "git-mcp.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "git-mcp.selectorLabels" -}}
app.kubernetes.io/name: {{ include "git-mcp.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "git-mcp.claimName" -}}
{{- default (include "git-mcp.fullname" .) .Values.persistence.existingClaim }}
{{- end }}

{{- define "git-mcp.secretName" -}}
{{- default (include "git-mcp.fullname" .) .Values.secrets.existingSecret }}
{{- end }}

{{- /*
The generated Secret's data as JSON (key -> base64 value): the live Secret's values on upgrades (lookup), new random
ones on install. Computed once per render and kept in .Values (a top-level key that no template serializes), so the
Secret and the Deployment's checksum/secret annotation always see the same values. Rendering secret.yaml twice used
to generate two different sets on install, and the first upgrade then restarted the pod although nothing had changed.
*/ -}}
{{- define "git-mcp.secretData" -}}
{{- if not (hasKey .Values "_generatedSecretData") -}}
{{- $existing := lookup "v1" "Secret" .Release.Namespace (include "git-mcp.fullname" .) -}}
{{- $live := dict -}}
{{- if $existing }}{{- $live = $existing.data | default dict }}{{- end -}}
{{- $keyName := .Values.secrets.keys.encryptionKey -}}
{{- $tokenName := .Values.secrets.keys.setupToken -}}
{{- $data := dict $keyName (get $live $keyName | default (randAscii 32 | b64enc | b64enc)) -}}
{{- if or .Values.secrets.generateSetupToken (hasKey $live $tokenName) -}}
{{- $_ := set $data $tokenName (get $live $tokenName | default (randAlphaNum 40 | b64enc)) -}}
{{- end -}}
{{- $_ := set .Values "_generatedSecretData" $data -}}
{{- end -}}
{{- get .Values "_generatedSecretData" | toJson -}}
{{- end }}

{{- define "git-mcp.baseUrl" -}}
{{- $u := required "baseUrl is required, e.g. --set baseUrl=https://git.example.com" .Values.baseUrl -}}
{{- if not (regexMatch "^https?://[^/?#@]+/?$" $u) -}}
{{- fail "baseUrl must be an http(s) origin without path, query or credentials" -}}
{{- end -}}
{{- trimSuffix "/" $u -}}
{{- end }}

{{- define "git-mcp.sshPublicHost" -}}
{{- if .Values.ssh.publicHost -}}
{{- .Values.ssh.publicHost -}}
{{- else -}}
{{- $u := include "git-mcp.baseUrl" . -}}
{{- regexReplaceAll "^https?://([^/:]+|\\[[^\\]]+\\])(:[0-9]+)?/?$" $u "${1}" -}}
{{- end -}}
{{- end }}

{{- define "git-mcp.sshPublicPort" -}}
{{- if .Values.ssh.publicPort -}}
{{- .Values.ssh.publicPort | int -}}
{{- else -}}
{{- .Values.ssh.service.port | int -}}
{{- end -}}
{{- end }}
