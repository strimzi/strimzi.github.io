---
layout: post
title: "Managing Strimzi Certificates with cert-manager"
date: 2026-12-17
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

In this guide, we will bootstrap self-signed root CAs directly using cert-manager. Keep in mind that this is just one example. In production environments, teams often manage their root CAs using external tools, enterprise PKI systems, or hardware security modules (HSMs). Those root CAs might not be managed by cert-manager directly at all. cert-manager also supports many other issuer types (such as HashiCorp Vault, Venafi, ACME/Let's Encrypt, or external issuer plugins) depending on your organization's infrastructure.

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
Next, we create two `ClusterIssuer` resources backed by the CA secrets created in the previous step. Strimzi and client applications will use these issuers to request end-entity certificates.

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

The `commonName` in the certificate must match the `metadata.name` of the `KafkaUser` because Kafka uses the certificate Common Name (CN) as the principal for authentication and authorization.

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

### Summary

Integrating Strimzi with cert-manager gives you centralized control over your certificates while keeping the convenience of Strimzi's Kubernetes operator model.
By combining:
* cert-manager for certificate lifecycle management,
* trust-manager to distribute CA bundles automatically, and
* Strimzi's `type: cert-manager` configuration,

you can seamlessly integrate Kafka security into your existing enterprise Public Key Infrastructure (PKI).

