---
layout: post
title: "Managing Strimzi Certificates with cert-manager"
date: 2026-12-23
author: tina_selenge
---

By default, Strimzi manages its own internal Certificate Authority (CA) to secure communication between brokers, operators, and clients. It creates the CA keys and certificates, signs component certificates, and handles renewals automatically.

While this works great out of the box, many organizations standardize their certificate management across Kubernetes using [cert-manager](https://cert-manager.io/). Strimzi now supports integrating with cert-manager directly. This lets cert-manager handle CA generation, certificate issuance, and renewals for both the Kafka cluster and its connecting clients.

In this walkthrough, we show how to configure an Apache Kafka cluster deployed by Strimzi to use cert-manager to issue certificates. cert-manager provides various different issuers, so while this setup might not match the exact architecture of your production infrastructure, it gives you a practical starting point to understand how to integrate cert-manager with your Strimzi-managed Kafka clusters.

Specifically, we will:
1. Install cert-manager and trust-manager.
2. Configure self-signed root issuers and generate CA secrets for the Cluster CA and Clients CA.
3. Configure cert-manager `ClusterIssuer` resources backed by those CAs.
4. Use trust-manager to distribute the CA certificates into the Kafka namespace.
5. Deploy the Strimzi Cluster Operator and a Kafka cluster configured with cert-manager.
6. Create a `KafkaTopic` and a `KafkaUser` with external TLS authentication, and request a client certificate with cert-manager.
7. Deploy example producer and consumer applications from [Strimzi client-examples](https://github.com/strimzi/client-examples) to produce and consume messages over mTLS.
8. Renew certificates and observe zero-downtime rolling updates.

### Prerequisites
Before starting, ensure you have:
*  A running Kubernetes cluster (such as Minikube, Kind, or a cloud-managed cluster).
* `kubectl` CLI installed and configured to connect to your cluster.
* `helm` (v3+) CLI installed for deploying cert-manager and trust-manager.
*  The [`cmctl` CLI](https://cert-manager.io/docs/reference/cmctl/) for triggering certificate renewals and inspecting cert-manager resources.

### Step 1: Install cert-manager and trust-manager
In this walkthrough, we use Helm to install cert-manager and trust-manager. If you prefer other installation methods, such as static manifests or OperatorHub, refer to the [cert-manager installation documentation](https://cert-manager.io/docs/installation/).

When installing cert-manager, we enable the `extraArgs={--enable-certificate-owner-ref=true}` flag so that cert-manager automatically cleans up generated Secrets when their corresponding `Certificate` resources are deleted.

```bash
helm repo add jetstack https://charts.jetstack.io --force-update
helm repo update
helm install cert-manager jetstack/cert-manager \
  --namespace cert-manager \
  --create-namespace \
  --version v1.22.0 \
  --set crds.enabled=true \
  --set "extraArgs={--enable-certificate-owner-ref=true}"
```

Let's create the namespace where we will run Kafka:
```bash
kubectl create namespace kafka
```

Next, we install [trust-manager](https://cert-manager.io/docs/trust/trust-manager/), which simplifies copying and syncing public CA certificates across namespaces. We configure trust-manager with permissions to write secret targets in the `kafka` namespace:
```bash
helm install trust-manager jetstack/trust-manager \
  --namespace cert-manager \
  --set secretTargets.enabled=true \
  --set secretTargets.authorizedSecretsAll=true \
  --set app.targetNamespaces={kafka} \
  --wait
```
This grants trust-manager the RBAC rules needed for accessing any secrets in the target namespace. Alternatively, you can use `secretTargets.authorizedSecrets` to provide a specific comma-separated array of secret names that the trust-manager is allowed to access in the target namespace.

You can also choose to install trust-manager in a different namespace from cert-manager namespace. However if trust-manager is running in a different namespace, you should set `app.trust.namespace` to the namespace holding the source CA Secrets (`cert-manager`).

### Step 2: Set up the Root Self-Signed Issuer and CA Certificates

We need two separate Certificate Authorities:
* **Cluster CA**: Used for communication between Kafka nodes, and operator to Kafka nodes communication.
* **Clients CA**: Used to sign and verify client certificates (such as applications or CLI users).

In this guide, we will bootstrap self-signed root CAs directly using cert-manager. We use this approach because it is the easiest way to get a working example. You can use it in the same way in your own clusters, but be aware that it is practically the same as what the Strimzi-managed CAs already do: a self-signed CA is generated and used to sign the certificates. 
The main value of integrating with cert-manager comes from using other kinds of CAs. In production environments, teams often manage their root CAs using external tools, enterprise PKI systems, or hardware security modules (HSMs). Those root CAs might not be managed by cert-manager directly at all. cert-manager also supports many other issuer types (such as HashiCorp Vault, Venafi, or external issuer plugins) depending on your organization's infrastructure. 

> **Note:** Issuers for public CAs, such as ACME/Let's Encrypt, cannot be used for the Cluster CA or Clients CA. The certificates Strimzi requests contain internal Kubernetes DNS names (for example `my-cluster-kafka-bootstrap.kafka.svc`) and custom Subjects such as `CN=my-user`, which public CAs do not issue certificates for.

Strimzi provides quickstart example files for setting up issuers and Kafka cluster that use cert-manager [here](https://github.com/strimzi/strimzi-kafka-operator/tree/main/examples/security/cert-manager), but these are for running everything in the same namespace without using trust-manager.

For our example setup, we create a namespace-scoped self-signed `Issuer` in the `cert-manager` namespace and request two `Certificate` resources with `isCA: true`. This keeps the bootstrap issuer and the resulting CA Secrets isolated within the `cert-manager` namespace.

Create a file named `ca-setup.yaml`:
```yaml
apiVersion: cert-manager.io/v1
kind: Issuer
metadata:
  name: selfsigned-issuer
  namespace: cert-manager
spec:
  selfSigned: {}
---
apiVersion: cert-manager.io/v1
kind: Certificate
metadata:
  name: my-cluster-cluster-ca
  namespace: cert-manager
spec:
  isCA: true
  commonName: Strimzi Cluster CA
  secretName: my-cluster-cluster-ca
  privateKey:
    algorithm: RSA
    size: 4096
  issuerRef:
    name: selfsigned-issuer
    kind: Issuer
    group: cert-manager.io
---
apiVersion: cert-manager.io/v1
kind: Certificate
metadata:
  name: my-cluster-clients-ca
  namespace: cert-manager
spec:
  isCA: true
  commonName: Strimzi Clients CA
  secretName: my-cluster-clients-ca
  privateKey:
    algorithm: RSA
    size: 4096
  issuerRef:
    name: selfsigned-issuer
    kind: Issuer
    group: cert-manager.io
```
Apply the file:
```bash
kubectl apply -f ca-setup.yaml
```
Once applied, cert-manager creates two secrets in the `cert-manager` namespace: `my-cluster-cluster-ca` and `my-cluster-clients-ca`. Each secret contains the `tls.crt` and `tls.key` keys.

### Step 3: Set up CA Issuers for the Kafka Cluster
Next, we create two `ClusterIssuer` resources backed by the CA secrets created in the previous step. Strimzi and client applications will use these issuers to request end-entity certificates. A `ClusterIssuer` reads the referenced CA Secret from the cluster resource namespace, which is the `cert-manager` namespace by default. You can change it with the `--cluster-resource-namespace` flag of the cert-manager controller, as described in the [cert-manager CA documentation](https://cert-manager.io/docs/configuration/ca/#deployment).

Create a file named `ca-issuers.yaml`:
```yaml
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: my-cluster-cluster-ca-issuer
spec:
  ca:
    secretName: my-cluster-cluster-ca
---
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: my-cluster-clients-ca-issuer
spec:
  ca:
    secretName: my-cluster-clients-ca
```
Apply the issuers:
```bash
kubectl apply -f ca-issuers.yaml
```

### Step 4: Use trust-manager to Sync CA Certificates into the Kafka Namespace

Strimzi requires access to the public CA certificates under a `ca.crt` key in a Secret within the Kafka namespace.

Instead of copying these manually, we use trust-manager's `Bundle` resource. The `Bundle` reads `tls.crt` from our CA secret in `cert-manager` and syncs it as `ca.crt` in a target Secret in the `kafka` namespace.

Create a file named `trust-bundles.yaml`:
```yaml
apiVersion: trust.cert-manager.io/v1alpha1
kind: Bundle
metadata:
  name: my-cluster-cluster-ca-bundle
spec:
  sources:
    - secret:
        name: my-cluster-cluster-ca
        key: tls.crt
  target:
    secret:
      key: ca.crt
    namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: kafka
---
apiVersion: trust.cert-manager.io/v1alpha1
kind: Bundle
metadata:
  name: my-cluster-clients-ca-bundle
spec:
  sources:
    - secret:
        name: my-cluster-clients-ca
        key: tls.crt
  target:
    secret:
      key: ca.crt
    namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: kafka
```
Apply the bundle resources:
```bash
kubectl apply -f trust-bundles.yaml
```

Check that the Secrets are populated in the `kafka` namespace:
```bash
kubectl get secrets -n kafka my-cluster-cluster-ca-bundle my-cluster-clients-ca-bundle
```

### Step 5: Deploy the Strimzi Operator and Kafka Cluster

Now let's install the Strimzi Cluster Operator in the `kafka` namespace:
```bash
kubectl create -f 'https://strimzi.io/install/latest?namespace=kafka' -n kafka
```

Wait until the Strimzi Operator is running:
```bash
kubectl wait pod -l name=strimzi-cluster-operator --for=condition=Ready --timeout=300s -n kafka
```

Next, we deploy a Kafka cluster with 3 combined nodes. We configure both `clusterCa` and `clientsCa` to use `type: cert-manager`, point them to the respective issuers, and reference the CA certificate Secrets managed by trust-manager.

Create a file named `kafka-cluster.yaml`:
```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaNodePool
metadata:
  name: dual-role
  namespace: kafka
  labels:
    strimzi.io/cluster: my-cluster
spec:
  replicas: 3
  roles:
    - controller
    - broker
  storage:
    type: jbod
    volumes:
      - id: 0
        type: persistent-claim
        size: 100Gi
        kraftMetadata: shared
---
apiVersion: kafka.strimzi.io/v1
kind: Kafka
metadata:
  name: my-cluster
  namespace: kafka
spec:
  clusterCa:
    generateCertificateAuthority: false
    type: cert-manager
    certManager:
      issuerRef:
        name: my-cluster-cluster-ca-issuer
        kind: ClusterIssuer
        group: cert-manager.io
      caCertRef:
        secretName: my-cluster-cluster-ca-bundle
        certificate: ca.crt
  clientsCa:
    generateCertificateAuthority: false
    type: cert-manager
    certManager:
      issuerRef:
        name: my-cluster-clients-ca-issuer
        kind: ClusterIssuer
        group: cert-manager.io
      caCertRef:
        secretName: my-cluster-clients-ca-bundle
        certificate: ca.crt
  kafka:
    version: 4.4.0
    metadataVersion: 4.4-IV2
    listeners:
      - name: plain
        port: 9092
        type: internal
        tls: false
      - name: tls
        port: 9093
        type: internal
        tls: true
        authentication:
          type: tls
    config:
      offsets.topic.replication.factor: 3
      transaction.state.log.replication.factor: 3
      transaction.state.log.min.isr: 2
      default.replication.factor: 3
      min.insync.replicas: 2
  entityOperator:
    topicOperator: {}
    userOperator: {}
```
Apply the Kafka deployment:
```bash
kubectl apply -f kafka-cluster.yaml
```

Strimzi will now create cert-manager `Certificate` resources for the broker listeners and internal components. You can view them with:
```bash
kubectl get certificates -n kafka
```

Wait until the Kafka cluster is ready:
```bash
kubectl wait kafka/my-cluster --for=condition=Ready --timeout=300s -n kafka
```

### Step 6: Create a KafkaTopic, KafkaUser, and Client Certificate with cert-manager
When using cert-manager for client certificates, Strimzi's User Operator does not generate the private key or certificate. Instead, you create a `KafkaUser` with `spec.authentication.type: tls-external` and define a cert-manager `Certificate` resource to issue the client credentials.

The certificate must follow these rules:
* The `commonName` must match the `metadata.name` of the `KafkaUser`, because Kafka uses the certificate Common Name (CN) as the principal for authentication and authorization.
* No other parts of the certificate Subject, such as `organizations` or `organizationalUnits`, should be set. Kafka builds the principal from the whole Subject, so any additional fields would change the principal (for example, to `CN=my-user,O=my-org`) and it would no longer match the `KafkaUser` and its ACLs. The example below sets only `commonName`.
* The `secretName` of the `Certificate` must be different from the name of the `KafkaUser`. The User Operator uses the `KafkaUser` name for the Secret it manages for users, so reusing it could lead to conflicts between the two Secrets. In the example below, the `KafkaUser` is named `my-user` and the Secret is named `my-user-tls`.

First, create a `KafkaTopic` for testing and configure the `KafkaUser` and cert-manager `Certificate`.
Create a file named `kafka-client-user.yaml`:
```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaTopic
metadata:
  name: my-topic
  namespace: kafka
  labels:
    strimzi.io/cluster: my-cluster
spec:
  partitions: 3
  replicas: 3
---
apiVersion: kafka.strimzi.io/v1
kind: KafkaUser
metadata:
  name: my-user
  namespace: kafka
  labels:
    strimzi.io/cluster: my-cluster
spec:
  authentication:
    type: tls-external
  authorization:
    type: simple
    acls:
      # consumer Acls for topic my-topic using consumer group my-group
      - resource:
          type: topic
          name: my-topic
          patternType: literal
        operations:
          - Describe
          - Read
        host: "*"
      - resource:
          type: group
          name: my-group
          patternType: literal
        operations:
          - Read
        host: "*"
      # Producer Acls for topic my-topic
      - resource:
          type: topic
          name: my-topic
          patternType: literal
        operations:
          - Create
          - Describe
          - Write
        host: "*"
---
apiVersion: cert-manager.io/v1
kind: Certificate
metadata:
  name: my-user-cert
  namespace: kafka
spec:
  commonName: my-user
  duration: 2160h
  renewBefore: 360h
  isCA: false
  issuerRef:
    name: my-cluster-clients-ca-issuer
    kind: ClusterIssuer
    group: cert-manager.io
  secretName: my-user-tls
  privateKey:
    algorithm: RSA
    encoding: PKCS8
    size: 4096
```

Apply the topic, user, and certificate:
```bash
kubectl apply -f kafka-client-user.yaml
```

cert-manager signs the certificate against `my-cluster-clients-ca-issuer` and stores `tls.crt` and `tls.key` in the Secret named `my-user-tls`.

### Step 7: Run Example Producer and Consumer Clients
To verify that everything works, we can deploy the example Java client applications from the [Strimzi client-examples repository](https://github.com/strimzi/client-examples). The repository includes example deployment files, but we create our own below so they load the correct user and CA certificates.

These applications load TLS credentials directly from Kubernetes secrets as environment variables in PEM format:
* The Cluster CA certificate (`ca.crt`) from the `my-cluster-cluster-ca-bundle` Secret for the truststore.
* The client certificate (`tls.crt`) and private key (`tls.key`) from the `my-user-tls` Secret for the keystore.

Create a file named `kafka-producer.yaml`:
```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: java-kafka-producer
  namespace: kafka
  labels:
    app: java-kafka-producer
spec:
  replicas: 1
  selector:
    matchLabels:
      app: java-kafka-producer
  template:
    metadata:
      labels:
        app: java-kafka-producer
    spec:
      containers:
        - name: java-kafka-producer
          image: quay.io/strimzi-examples/java-kafka-producer:latest
          env:
            - name: STRIMZI_TOPIC
              value: my-topic
            - name: STRIMZI_DELAY_MS
              value: "1000"
            - name: STRIMZI_LOG_LEVEL
              value: "INFO"
            - name: STRIMZI_MESSAGE_COUNT
              value: "1000000"
            - name: KAFKA_BOOTSTRAP_SERVERS
              value: my-cluster-kafka-bootstrap:9093
            - name: KAFKA_KEY_SERIALIZER
              value: org.apache.kafka.common.serialization.StringSerializer
            - name: KAFKA_VALUE_SERIALIZER
              value: org.apache.kafka.common.serialization.StringSerializer
            - name: KAFKA_SECURITY_PROTOCOL
              value: SSL
            - name: KAFKA_SSL_TRUSTSTORE_CERTIFICATES
              valueFrom:
                secretKeyRef:
                  name: my-cluster-cluster-ca-bundle
                  key: ca.crt
            - name: KAFKA_SSL_TRUSTSTORE_TYPE
              value: PEM
            - name: KAFKA_SSL_KEYSTORE_CERTIFICATE_CHAIN
              valueFrom:
                secretKeyRef:
                  name: my-user-tls
                  key: tls.crt
            - name: KAFKA_SSL_KEYSTORE_KEY
              valueFrom:
                secretKeyRef:
                  name: my-user-tls
                  key: tls.key
            - name: KAFKA_SSL_KEYSTORE_TYPE
              value: PEM
```

Create a file named `kafka-consumer.yaml`:
```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: java-kafka-consumer
  namespace: kafka
  labels:
    app: java-kafka-consumer
spec:
  replicas: 1
  selector:
    matchLabels:
      app: java-kafka-consumer
  template:
    metadata:
      labels:
        app: java-kafka-consumer
    spec:
      containers:
        - name: java-kafka-consumer
          image: quay.io/strimzi-examples/java-kafka-consumer:latest
          env:
            - name: STRIMZI_TOPIC
              value: my-topic
            - name: STRIMZI_LOG_LEVEL
              value: "INFO"
            - name: STRIMZI_MESSAGE_COUNT
              value: "1000000"
            - name: KAFKA_BOOTSTRAP_SERVERS
              value: my-cluster-kafka-bootstrap:9093
            - name: KAFKA_GROUP_ID
              value: my-group
            - name: KAFKA_KEY_DESERIALIZER
              value: org.apache.kafka.common.serialization.StringDeserializer
            - name: KAFKA_VALUE_DESERIALIZER
              value: org.apache.kafka.common.serialization.StringDeserializer
            - name: KAFKA_SECURITY_PROTOCOL
              value: SSL
            - name: KAFKA_SSL_TRUSTSTORE_CERTIFICATES
              valueFrom:
                secretKeyRef:
                  name: my-cluster-cluster-ca-bundle
                  key: ca.crt
            - name: KAFKA_SSL_TRUSTSTORE_TYPE
              value: PEM
            - name: KAFKA_SSL_KEYSTORE_CERTIFICATE_CHAIN
              valueFrom:
                secretKeyRef:
                  name: my-user-tls
                  key: tls.crt
            - name: KAFKA_SSL_KEYSTORE_KEY
              valueFrom:
                secretKeyRef:
                  name: my-user-tls
                  key: tls.key
            - name: KAFKA_SSL_KEYSTORE_TYPE
              value: PEM
```

Apply both deployments:
```bash
kubectl apply -f kafka-producer.yaml
kubectl apply -f kafka-consumer.yaml
```

You can view the logs of the producer and consumer to confirm that messages are being sent and received securely:
```bash
kubectl logs deployment/java-kafka-producer -n kafka -f
kubectl logs deployment/java-kafka-consumer -n kafka -f
```
The producer and consumer establish a TLS connection to port 9093, verify the broker certificate using the cluster CA, and authenticate as `my-user` using the certificate issued by cert-manager.

### Step 8: Renewing Certificates
Certificate renewal is an important part of day-2 operations. With cert-manager and Strimzi, you can renew both CA certificates and component end-entity certificates smoothly.

#### Renewing the Cluster CA Certificate
You can trigger a renewal of the Cluster CA certificate manually using the `cmctl` CLI tool:
```bash
cmctl renew my-cluster-cluster-ca -n cert-manager
```

By default, cert-manager generates a brand new private key when issuing a new certificate via `cmctl renew` or when the Secret is deleted. If you prefer to keep the same private key during renewals, you can configure `rotationPolicy: Never` under `spec.privateKey` in your `Certificate` resource:
```yaml
spec:
  privateKey:
    rotationPolicy: Never
```
When configured with `rotationPolicy: Never`, running `cmctl renew` creates a new certificate signed by the existing private key.

Once the Cluster CA certificate is renewed:
1. trust-manager detects the updated certificate in `my-cluster-cluster-ca` and automatically updates the `my-cluster-cluster-ca-bundle` Secret in the `kafka` namespace.
2. The Strimzi Cluster Operator detects the change in `my-cluster-cluster-ca-bundle` and starts rolling out the new certificate. You can see that this is happening from the operator log:
```bash
kubectl logs deployment/strimzi-cluster-operator -n kafka | grep "Cluster CA certificate renewal"
```

3. Strimzi initiates a rolling restart of the Kafka cluster. During this process, truststores are updated so brokers and clients trust both the old and new CA certificates during the transition.

You can then trigger renewal for the component certificates (such as broker and internal operator certificates):
```bash
# List component certificates
kubectl get certificates -n kafka
# Renew a specific broker certificate using cmctl
cmctl renew my-cluster-dual-role-0 -n kafka
```

cert-manager issues new certificates and updates the corresponding Secrets. Strimzi detects the updated secrets and rolls the broker pods to use the new certificates. Once all components are using certificates signed by the new CA key, the operator removes the old CA certificates from the trust bundle.

#### Renewing the Clients CA Certificate and User Certificates
Renewing the Clients CA certificate follows a similar workflow:
1. Trigger renewal of the Clients CA certificate:
```bash
cmctl renew my-cluster-clients-ca -n cert-manager
```
2. trust-manager detects the updated certificate and syncs it to the `my-cluster-clients-ca-bundle` Secret in the `kafka` namespace.
3. The Strimzi Cluster Operator detects the updated CA certificate and performs a rolling restart of the Kafka cluster so brokers trust the new Clients CA certificate.
4. Next, trigger certificate renewal for the client user (`my-user`):
```bash
cmctl renew my-user-cert -n kafka
```
5. Once cert-manager updates `my-user-tls`, restart the client applications to load the newly issued certificate:
```bash
kubectl rollout restart deployment/java-kafka-producer deployment/java-kafka-consumer -n kafka
```

The clients will reconnect and authenticate against the Kafka cluster using the renewed credentials without disruption.

### Things to be careful about

* **Protect the `ClusterIssuer` resources.** In this walkthrough, we use `ClusterIssuer` resources backed by the Cluster CA and Clients CA. Anyone who is allowed to create `Certificate` or `CertificateRequest` resources that reference them (in any namespace, unless you restrict this) can mint certificates signed by these CAs. This means they can issue broker certificates, or client certificates that Kafka will accept. The same applies to anyone who can modify the `ClusterIssuer` resources.
* **Client certificates do not need a `KafkaUser`.** Kafka only verifies that a client certificate is signed by the Clients CA and uses its Subject as the principal. A certificate issued by the Clients CA issuer therefore works even if no matching `KafkaUser` resource exists. Also, if a certificate is minted with a Common Name that matches an existing `KafkaUser`, it gets all the ACLs configured for that user.
* **Protect the CA Secrets.** The CA Secrets in the `cert-manager` namespace contain the CA private keys. Anyone who can read them can sign certificates without going through cert-manager at all. Restrict access to them as well as to the namespace itself.

#### Restricting access to the issuers

To address some of the concerns above, you can consider the following options:

* **Kubernetes RBAC.** 
The Strimzi installation only gives the Cluster Operator permission to manage `Certificate` resources in the namespaces it watches. It does not limit anyone else. 
Other users and ServiceAccounts are covered by whatever RBAC you already have. By default, the cert-manager Helm chart adds permissions for `Certificate`, `CertificateRequest` and `Issuer` resources to the built-in `edit` and `admin` roles, so anyone with those roles in a namespace can request certificates there, including from a `ClusterIssuer`. 
Review who has these roles. To limit who can create `Certificate` and `CertificateRequest` resources, either avoid granting `edit` or `admin` in those namespaces, or set `global.rbac.aggregateClusterRoles: false` in the cert-manager Helm chart and use dedicated roles instead. 
Also keep the permission to modify `ClusterIssuer` resources limited to cluster administrators. 
Even then, anyone who can create a `Certificate` can still use the `ClusterIssuer` from their own namespace, so this approach is mainly suitable when only a small, trusted group of people has that access. 
It is risky on shared clusters where many teams have access.

* **ValidatingAdmissionPolicy** (built into Kubernetes, GA since 1.30). 
This can reject any `Certificate` or `CertificateRequest` that references the Strimzi `ClusterIssuer` resources from outside the `kafka` namespace. 
You don't need to install anything extra, but you need to create both a `ValidatingAdmissionPolicy` and a `ValidatingAdmissionPolicyBinding`. 
It restricts which namespaces can use the issuers, but it doesn't restrict what is requested inside the certificate, and it doesn't stop someone inside the `kafka` namespace from requesting certificates.
When using it, we recommend trying the `[Warn, Audit]` `validationActions` first to check that nothing legitimate is blocked, then switching to `[Deny]`.
The following example only allows the `kafka` namespace to use the two `ClusterIssuer` resources from this walkthrough:

  ```yaml
  apiVersion: admissionregistration.k8s.io/v1
  kind: ValidatingAdmissionPolicy
  metadata:
    name: restrict-strimzi-cluster-issuers
  spec:
    failurePolicy: Fail
    matchConstraints:
      resourceRules:
        - apiGroups: ["cert-manager.io"]
          apiVersions: ["v1"]
          operations: ["CREATE", "UPDATE"]
          resources: ["certificates", "certificaterequests"]
    validations:
      # issuerRef.kind is optional and defaults to Issuer
      - expression: >-
          request.namespace == 'kafka' ||
          !has(object.spec.issuerRef.kind) ||
          object.spec.issuerRef.kind != 'ClusterIssuer' ||
          !(object.spec.issuerRef.name in ['my-cluster-cluster-ca-issuer', 'my-cluster-clients-ca-issuer'])
        message: "The Strimzi ClusterIssuers can only be used from the kafka namespace"
        reason: Forbidden
  ---
  apiVersion: admissionregistration.k8s.io/v1
  kind: ValidatingAdmissionPolicyBinding
  metadata:
    name: restrict-strimzi-cluster-issuers
  spec:
    policyName: restrict-strimzi-cluster-issuers
    # Switch to [Deny] once you have verified
    validationActions: [Warn, Audit]
  ```

* **Namespace-scoped `Issuer`.** 
Using an `Issuer` in the `kafka` namespace instead of a `ClusterIssuer` avoids cross-namespace use entirely. 
Note that a CA `Issuer` needs its CA Secret in the same namespace, which changes the layout used in this walkthrough where the CA keys are kept in the `cert-manager` namespace. 
With a self-signed CA this is practically what the Strimzi-managed CAs already do, so the benefit comes from issuers that do not keep the CA private key in the cluster, such as HashiCorp Vault.

* **cert-manager approval policy.**
This controls which certificates can be requested from each issuer.
To use it, you have to disable cert-manager's default approver with the Helm option `disableAutoApproval=true`, install approver-policy, and write `CertificateRequestPolicy` rules that tie each issuer to the `kafka` namespace.
The installation steps can be found in the [approver-policy installation guide](https://cert-manager.io/docs/policy/approval/approver-policy/installation/).
You can also restrict the Subject of client certificates, for example the Common Name is required but the other Subject fields are not allowed. 
Because `CertificateRequest` resources are created by the cert-manager controller, the policy cannot tell who asked for a certificate. The restrictions come from the issuer, the namespace, and the allowed fields. 
This is the most thorough option, but it is another component to run. 
Also, once the default approver is disabled, every `CertificateRequest` in the cluster, for any issuer, needs a matching policy, not just the ones for Strimzi. 
This includes the broker and component certificates that Strimzi requests from the Cluster CA issuer.
Without a matching policy, the requests are never approved and no certificates are issued, so that is a big change on a shared cluster.

### Summary

Integrating Strimzi with cert-manager gives you centralized control over your certificates while keeping the convenience of Strimzi's Kubernetes operator model.
By combining:
* cert-manager for certificate lifecycle management,
* trust-manager to distribute CA bundles automatically, and
* Strimzi's `type: cert-manager` configuration,

you can seamlessly integrate Kafka security into your existing enterprise Public Key Infrastructure (PKI).

