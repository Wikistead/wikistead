{{/* The release's name for a resource. Kept short: these names appear in Service DNS. */}}
{{- define "wikistead.fullname" -}}
{{- if .Values.fullnameOverride }}{{ .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}{{ .Release.Name | trunc 63 | trimSuffix "-" }}{{ end }}
{{- end }}

{{/*
The admin Secret's name. The runtime Secret (`secrets.existingSecret`) never carries the database's privileged
credential. This one does, and only the few workloads that need an admin connection mount it.
*/}}
{{- define "wikistead.adminSecret" -}}
{{- .Values.secrets.adminSecret | default (printf "%s-admin" (include "wikistead.fullname" .)) -}}
{{- end }}

{{/*
OpenFGA's datastore Secret. OpenFGA connects as a role of its own (`openfga`, owner of the `openfga` database and nothing
else), so it reads neither the runtime Secret nor the admin one: this Secret holds only that role's password (`openfga-db-password`).
*/}}
{{- define "wikistead.openfgaSecret" -}}
{{- .Values.secrets.openfgaSecret | default (printf "%s-openfga" (include "wikistead.fullname" .)) -}}
{{- end }}

{{/*
The URI OpenFGA connects with. The migration hook gets the same one so it reconciles the role OpenFGA
uses. Kubernetes fills in `$(OPENFGA_DB_PASSWORD)` from the Secret above without URL-encoding (the
generated password is alphanumeric).
*/}}
{{- define "wikistead.openfgaDatastoreUri" -}}
{{- .Values.openfga.datastoreUri | default (printf "postgres://openfga:$(OPENFGA_DB_PASSWORD)@%s-postgres:5432/openfga" (include "wikistead.fullname" .)) -}}
{{- end }}

{{/* The env entries that hand a container OpenFGA's datastore URI. Optional Secret when an operator supplied their own URI. */}}
{{- define "wikistead.openfgaDatastoreEnv" -}}
- { name: OPENFGA_DB_PASSWORD, valueFrom: { secretKeyRef: { name: {{ include "wikistead.openfgaSecret" . }}, key: openfga-db-password{{ if .Values.openfga.datastoreUri }}, optional: true{{ end }} } } }
- { name: OPENFGA_DATASTORE_URI, value: {{ include "wikistead.openfgaDatastoreUri" . | quote }} }
{{- end }}

{{/*
An init container that waits for what the pod needs. Kubernetes starts every pod of a release at once, so
without it a pod that is faster than the database crashes until the database is up, and the migration Job
uses up its retries. It runs the server image, which the chart pulls anyway, so it also works with external
services. Conditions: see apps/server/src/scripts/wait-for.ts.

  include "wikistead.waitFor" (dict "root" . "conditions" (list "migrations" "openfga"))

DATABASE_URL is mounted only for a condition that reads the database. With "openfgaDatastore" the pod gets
OpenFGA's own datastore URI and nothing else.
*/}}
{{- define "wikistead.waitFor" -}}
{{- $root := .root -}}
- name: wait-for
  image: {{ include "wikistead.image" (list $root.Values.server $root) }}
  imagePullPolicy: {{ $root.Values.image.pullPolicy }}
  command:
    - node
    - dist/scripts/wait-for.js
    - --timeout={{ int $root.Values.waitFor.timeoutSeconds }}
    {{- range .conditions }}
    - {{ . }}
    {{- end }}
  securityContext: {{- include "wikistead.securityContext" (list dict $root) | nindent 4 }}
  {{- if .openfgaDatastore }}
  env:
    {{- include "wikistead.openfgaDatastoreEnv" $root | nindent 4 }}
  {{- else }}
  envFrom:
    - configMapRef: { name: {{ include "wikistead.fullname" $root }}-config }
  {{- $needsDb := or (has "database" .conditions) (has "migrations" .conditions) }}
  {{- if or $needsDb $root.Values.extraEnv }}
  env:
    {{- if $needsDb }}
    - { name: DATABASE_URL, valueFrom: { secretKeyRef: { name: {{ $root.Values.secrets.existingSecret }}, key: DATABASE_URL } } }
    {{- end }}
    {{- with $root.Values.extraEnv }}{{- toYaml . | nindent 4 }}{{- end }}
  {{- end }}
  {{- end }}
{{- end }}

{{- define "wikistead.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
One image reference.

A digest takes precedence over a tag when both are given. One helper so the rule is the same for
all three services.
*/}}
{{- define "wikistead.image" -}}
{{- $svc := index . 0 -}}{{- $root := index . 1 -}}
{{- $digest := $svc.image.digest | default $root.Values.image.digest -}}
{{- $tag := $svc.image.tag | default $root.Values.image.tag | default $root.Chart.AppVersion -}}
{{- $repo := printf "%s/%s" (trimSuffix "/" $root.Values.image.registry) $svc.image.repository -}}
{{- if $digest }}{{ printf "%s@%s" $repo $digest }}{{ else }}{{ printf "%s:%s" $repo $tag }}{{ end }}
{{- end }}

{{/* Where the application reaches each middleware: the bundled Service, or what the operator gave. */}}
{{- define "wikistead.postgresUrl" -}}
{{- if .Values.postgres.externalUrl }}{{ .Values.postgres.externalUrl }}
{{- else }}postgres://app:app@{{ include "wikistead.fullname" . }}-postgres:5432/app{{ end }}
{{- end }}
{{- define "wikistead.valkeyUrl" -}}
{{- if .Values.valkey.externalUrl }}{{ .Values.valkey.externalUrl }}
{{- else }}redis://{{ include "wikistead.fullname" . }}-valkey:6379{{ end }}
{{- end }}
{{- define "wikistead.openfgaApiUrl" -}}
{{- if .Values.openfga.externalApiUrl }}{{ .Values.openfga.externalApiUrl }}
{{- else }}http://{{ include "wikistead.fullname" . }}-openfga:8080{{ end }}
{{- end }}
{{- define "wikistead.meiliHost" -}}
{{- if .Values.meilisearch.externalHost }}{{ .Values.meilisearch.externalHost }}
{{- else }}http://{{ include "wikistead.fullname" . }}-meilisearch:7700{{ end }}
{{- end }}
{{- define "wikistead.s3Endpoint" -}}
{{- if .Values.seaweedfs.externalEndpoint }}{{ .Values.seaweedfs.externalEndpoint }}
{{- else }}http://{{ include "wikistead.fullname" . }}-seaweedfs:9000{{ end }}
{{- end }}

{{/*
The public name of the in-chart object store (empty when storage is external: managed S3/R2 is
reached by the browser at its own address, so the server signs with S3_ENDPOINT as before).
*/}}
{{- define "wikistead.s3PublicHost" -}}
{{- if .Values.seaweedfs.externalEndpoint }}{{ "" }}
{{- else if .Values.seaweedfs.publicHost }}{{ .Values.seaweedfs.publicHost }}
{{- else }}s3.{{ .Values.host }}{{ end }}
{{- end }}

{{/*
The content of the shared ConfigMap and Secret, for a pod-template checksum annotation.
Environment is read only at container start, and changing a ConfigMap or Secret does not change the
Deployment spec, so pods would keep old values. The hash makes the pod template change and roll out.
*/}}
{{- define "wikistead.envChecksum" -}}
{{ include (print $.Template.BasePath "/config.yaml") . }}
{{ include (print $.Template.BasePath "/secret.yaml") . }}
{{- end }}

{{/*
Fails the render, before any manifest is written, when `workspaceHostTemplate` does not match what
`ingress.wildcardHost` actually serves.

Only the `{slug}.<host>` form is routed by the `*.<host>` wildcard rule. A template like
`https://{slug}.example.com` against `host: wikistead.example.com` would otherwise just 404.
*/}}
{{- define "wikistead.validateWorkspaceHostTemplate" -}}
{{- if and .Values.workspaceHostTemplate .Values.singleTenant.enabled }}
{{- fail "workspaceHostTemplate is set while singleTenant.enabled is true. A single-workspace install has one address (host); the server refuses to start with both. Unset workspaceHostTemplate, or set singleTenant.enabled: false to host several workspaces." }}
{{- end }}
{{- if .Values.workspaceHostTemplate }}
{{- if not .Values.ingress.wildcardHost }}
{{- fail (printf "workspaceHostTemplate is set to %q but ingress.wildcardHost is false, so nothing serves the wildcard a workspace address needs. Set ingress.wildcardHost: true, or unset workspaceHostTemplate." .Values.workspaceHostTemplate) }}
{{- end }}
{{- $host := .Values.workspaceHostTemplate }}
{{- $host = trimPrefix "https://" $host }}
{{- $host = trimPrefix "http://" $host }}
{{- $host = splitList "/" $host | first }}
{{- $host = splitList ":" $host | first }}
{{- $expected := printf "{slug}.%s" .Values.host }}
{{- if ne $host $expected }}
{{- fail (printf "workspaceHostTemplate's host (%s) does not match %s, which is the one shape ingress.wildcardHost's *.%s rule actually routes. Set workspaceHostTemplate to https://%s (keeping your own scheme/port)." $host $expected .Values.host $expected) }}
{{- end }}
{{- end }}
{{- end }}

{{/*
The pod's and the container's securityContext: the chart-wide block with a service's own merged over it.
Called with (list <service values or an empty dict> .).
*/}}
{{- define "wikistead.podSecurityContext" -}}
{{- $svc := index . 0 -}}{{- $root := index . 1 -}}
{{- toYaml (mergeOverwrite (deepCopy ($root.Values.podSecurityContext | default dict)) ($svc.podSecurityContext | default dict)) -}}
{{- end }}
{{- define "wikistead.securityContext" -}}
{{- $svc := index . 0 -}}{{- $root := index . 1 -}}
{{- toYaml (mergeOverwrite (deepCopy ($root.Values.securityContext | default dict)) ($svc.securityContext | default dict)) -}}
{{- end }}
