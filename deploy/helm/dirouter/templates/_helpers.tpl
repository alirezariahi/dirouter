{{- define "dirouter.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}{{ .Release.Name | trunc 50 | trimSuffix "-" }}{{- else -}}{{ printf "%s-%s" .Release.Name .Chart.Name | trunc 50 | trimSuffix "-" }}{{- end -}}
{{- end -}}

{{- define "dirouter.labels" -}}
app.kubernetes.io/part-of: dirouter
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}

{{/* selector labels: (dict "ctx" $ "component" "gateway") */}}
{{- define "dirouter.selector" -}}
app.kubernetes.io/name: {{ .component }}
app.kubernetes.io/instance: {{ .ctx.Release.Name }}
{{- end -}}

{{- define "dirouter.image" -}}
{{ .ctx.Values.image.registry }}/{{ .app }}:{{ .ctx.Values.image.tag | default .ctx.Chart.AppVersion }}
{{- end -}}

{{- define "dirouter.host" -}}
{{- $h := index .ctx.Values.hosts .name -}}{{ $h | default (printf "%s.%s" .name .ctx.Values.domain) }}
{{- end -}}

{{- define "dirouter.secretName" -}}
{{ .Values.secrets.existingSecret | default (printf "%s-secrets" (include "dirouter.fullname" .)) }}
{{- end -}}

{{- define "dirouter.valkeyUrl" -}}
{{- if .Values.valkey.enabled -}}redis://{{ include "dirouter.fullname" . }}-valkey:6379{{- else -}}{{ required "valkeyUrl is required (or enable valkey)" .Values.valkeyUrl }}{{- end -}}
{{- end -}}

{{- /*
VALKEY_URL carries the Valkey password, so it comes from the Secret, never a plain value in the
Deployment. Only an existing Secret made before VALKEY_URL was expected in it keeps the plain
value (secrets.valkeyUrlInExistingSecret: false).
*/}}
{{- define "dirouter.valkeyFromSecret" -}}
{{- if or (not .Values.secrets.existingSecret) .Values.secrets.valkeyUrlInExistingSecret -}}true{{- end -}}
{{- end -}}

{{- define "dirouter.valkeyUrlEnv" -}}
{{- if include "dirouter.valkeyFromSecret" . }}
- name: VALKEY_URL
  valueFrom: { secretKeyRef: { name: {{ include "dirouter.secretName" . }}, key: VALKEY_URL } }
{{- else }}
- { name: VALKEY_URL, value: {{ include "dirouter.valkeyUrl" . | quote }} }
{{- end }}
{{- end -}}

{{- /*
extraEnv: a string is a plain value; a map is a `valueFrom` (e.g. secretKeyRef), so secrets
never have to be written into the values or the rendered Deployment.
*/}}
{{- define "dirouter.extraEnv" -}}
{{- range $name, $value := . }}
{{- if kindIs "map" $value }}
- name: {{ $name }}
  valueFrom: {{- toYaml $value | nindent 4 }}
{{- else }}
- { name: {{ $name }}, value: {{ $value | quote }} }
{{- end }}
{{- end }}
{{- end -}}

{{- define "dirouter.containerSecurity" -}}
allowPrivilegeEscalation: false
capabilities: { drop: [ALL] }
{{- end -}}

{{/* Secret environment, only the names a service needs: (dict "ctx" $ "names" (list ...)). */}}
{{- define "dirouter.secretEnv" -}}
{{- $s := include "dirouter.secretName" .ctx -}}
{{- range $name := .names }}
- name: {{ $name }}
  valueFrom: { secretKeyRef: { name: {{ $s }}, key: {{ $name }} } }
{{- end }}
{{- end -}}

{{- define "dirouter.pod" -}}
{{- with .Values.imagePullSecrets }}
imagePullSecrets: {{ toYaml . | nindent 2 }}
{{- end }}
securityContext: {{ toYaml .Values.podSecurityContext | nindent 2 }}
{{- with .Values.nodeSelector }}
nodeSelector: {{ toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.tolerations }}
tolerations: {{ toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.affinity }}
affinity: {{ toYaml . | nindent 2 }}
{{- end }}
{{- end -}}
