---
layout: post
title: "One Strimzi setup, from a single-node appliance to multi-node Kubernetes"
date: 2026-12-24
author: mohiadeen_ameerkhan
---

We ship software that runs at our customers' sites, and Apache Kafka is part of it.
It is our internal event bus, and most customers never need to know it is there.
Usually nobody on site has Kafka experience, so we leave the routine Kafka work to the Strimzi operators.

The same software runs in two shapes: a single-host appliance, and a multi-node Kubernetes cluster that the customer provides.
Neither can depend on a public container registry, because some sites have no internet access.

This post describes how we deliver Strimzi and its updates to these sites, how one set of custom resources covers both shapes, and what broke along the way.
The examples use Strimzi 1.3.0 and Kafka 4.3.1.

<!--more-->

### Why Strimzi

Before Strimzi, Kafka came from a generic Helm chart as a single broker with a 5 GiB volume.
Every broker restart was an outage for every service that used Kafka.
Topics were created automatically with default settings, and nobody on site could fix them.

We wanted three things that an operator gives you and a plain chart does not:

* Several Kafka nodes, with rolling restarts that check the health of the cluster before each step.
* Topics, users and ACLs declared as Kubernetes resources and shipped with the product.
* Kafka Connect managed in the same way.

### Delivering images without a public registry

The two shapes get their images in different ways:

![How the images reach the single host and the multi-node cluster](/assets/images/posts/2026-12-24-strimzi-image-delivery.svg)

* **Single host:** the images are packed into the appliance as archives. On first boot, they are imported into the node's container runtime and tagged with the registry name that the charts use. With `imagePullPolicy: IfNotPresent`, Kubernetes finds them locally and never contacts a registry.
* **Multi-node:** the installer starts a registry inside the cluster and pushes the images into it. It is exposed on a NodePort, so each node pulls from `localhost`, and the site's DNS doesn't need to resolve cluster Service names. The exception is IPv6-only clusters, where the registry needs a DNS name that every node can resolve.

#### Telling Strimzi where the images are

The Cluster Operator does not only run its own image.
It also chooses the images for the Kafka nodes, the Topic and User Operators, Kafka Connect and the init container.
If you change only the image in the operator's Deployment, the operator starts, and then the Kafka pods try to pull from Quay.io.

The operator reads these image names from its environment variables:

```yaml
env:
  - name: STRIMZI_KAFKA_IMAGES
    value: |
      4.2.0=registry.example.local:5000/strimzi/kafka:1.3.0-kafka-4.2.0
      4.2.1=registry.example.local:5000/strimzi/kafka:1.3.0-kafka-4.2.1
      4.2.2=registry.example.local:5000/strimzi/kafka:1.3.0-kafka-4.2.2
      4.3.0=registry.example.local:5000/strimzi/kafka:1.3.0-kafka-4.3.0
      4.3.1=registry.example.local:5000/strimzi/kafka:1.3.0-kafka-4.3.1
  # The same format is used for STRIMZI_KAFKA_CONNECT_IMAGES
  # and STRIMZI_KAFKA_MIRROR_MAKER_2_IMAGES
  - name: STRIMZI_DEFAULT_TOPIC_OPERATOR_IMAGE
    value: registry.example.local:5000/strimzi/operator:1.3.0
  - name: STRIMZI_DEFAULT_USER_OPERATOR_IMAGE
    value: registry.example.local:5000/strimzi/operator:1.3.0
  - name: STRIMZI_DEFAULT_KAFKA_INIT_IMAGE
    value: registry.example.local:5000/strimzi/operator:1.3.0
```

Our chart builds all of these from one registry value.
If you use Strimzi's own Helm chart, `defaultImageRegistry` and `defaultImageRepository` do the same job.

The `STRIMZI_KAFKA_IMAGES` list needs care.
At startup, the operator checks that the list has an entry for every Kafka version it supports, not only for the one you use.
It checks the names, not whether the images exist, so you can list all of them and ship only the image you run.
For scale, the compressed Kafka image is about 390 MiB, and the operator image is about 210 MiB.

We got this wrong at first.
To keep the bundle small, we mapped every supported version to our one Kafka image.
If `spec.kafka.version` had ever been changed, the operator would have run the wrong Kafka version without any warning.
We now use the correct name for each version, as in Strimzi's own installation files, and still ship only one image.
If someone picks a version that is not on site, the first restarted pod fails to pull its image, and the reason is easy to see.

#### Kafka Connect without a build on site

We run the Debezium PostgreSQL connector on Kafka Connect.
Strimzi can build a Connect image with plugins through `spec.build`, but that needs to download the plugins and push the result to a registry from the running cluster.
Instead, we build the image in CI and set `spec.image`:

```dockerfile
FROM quay.io/debezium/connect:3.6.3 AS debezium-source

FROM quay.io/strimzi/kafka:1.3.0-kafka-4.3.1
COPY --from=debezium-source /kafka/connect/debezium-connector-postgres \
     /opt/kafka/plugins/debezium-connector-postgres
USER root
RUN chmod -R a+rX /opt/kafka/plugins/
USER 1001
```

The Debezium image has its own entrypoint and does not work with Strimzi, so we take only the plugin from it and keep the Strimzi image as the base.
The image has to be rebuilt for every Strimzi upgrade.

The connector itself is a `KafkaConnector` resource with `autoRestart` enabled, so a failed connector is restarted without anyone calling the REST API.

### Updates

An update arrives as one signed bundle with the images, the Helm charts and the CRDs.
Sites without internet access host it on a local file share or web server.
An administrator starts the update from the product's own console, and Kafka is just one part of it.

After checking the signature and backing up the database, an upgrade job does the following:

1. Applies the CRDs, including Strimzi's, with `kubectl apply --server-side`. Helm installs CRDs from a chart's `crds/` directory but never upgrades them.
2. Loads the new images.
3. Runs `helm upgrade` for each chart in dependency order, with Kafka before the applications that use it.
4. Waits for the rollouts to finish.

From there, the Cluster Operator rolls the Kafka nodes onto the new image one at a time.

#### What our first version change taught us

We have changed the Strimzi version once so far, from 1.0.0 with Kafka 4.2.0 to 1.3.0 with Kafka 4.3.1.
We found two problems on test clusters, on fresh installations of the new build, and fixed both in our packaging.
So this part is about packaging a new Strimzi version, not about upgrading a running site.

**The operator was missing a permission.**
We maintain our own copy of the Cluster Operator's RBAC rules.
Our test clusters had the Gateway API `TLSRoute` CRD installed, and the new operator lists those resources.
Our ClusterRole did not allow it, so the `Kafka` resource stayed `NotReady` and the Entity Operator was never created.
On those clusters, each installation failed after 30 minutes of Helm timeouts.
The rules do change between releases: `tlsroutes` was added in 1.1.0, and `serviceaccounts/token` in 1.3.0.

**The CRDs were still from the old version.**
This one hurt us more.
We had updated the operator but not the CRDs in our chart.
Strimzi 1.3.0 writes a field to the `Kafka` resource that did not exist in 1.0.0: `status.clusterSecurity`.
The old CRD doesn't have that field, so the Kubernetes API server dropped it.
Each write still triggered another reconciliation, which found the field missing and wrote it again, about ten times per second.

During a large test run, the operator was responsible for 79% of all requests to the API server.
The control plane lost its etcd lease 39 times in about six hours, and the application running on the cluster slowed down to almost nothing.
Strimzi's documentation tells you to update the CRDs, so this was our mistake, but it is easy to make.
Another user [reported a similar loop](https://github.com/strimzi/strimzi-kafka-operator/issues/10576) on running clusters after upgrading from 0.41.0 to 0.43.0, and the cause there was also outdated CRDs.

Our build now fails if the Strimzi CRDs and the operator image have different versions.
If you package Strimzi yourself, I recommend adding this check first.

#### What to plan for

* **A new operator means new Kafka images, even if the Kafka version stays the same.** The image tag contains both versions, so moving from Strimzi 1.2.0 to 1.3.0 on Kafka 4.3.1 changes the image from `1.2.0-kafka-4.3.1` to `1.3.0-kafka-4.3.1` and rolls the brokers. The new image has to be on site before the operator is upgraded.
* **Customers skip releases.** Strimzi 1.4.0 drops Kafka 4.2.x. A site that jumps to it from Kafka 4.2 gets an unsupported version error until `spec.kafka.version` changes too. Strimzi describes this as a [multi-version upgrade](https://strimzi.io/docs/operators/latest/deploying.html#con-upgrade-paths-str). You can test that path, or require an intermediate update, which our updater supports.
* **`metadataVersion` affects the way back.** Strimzi's documentation says to upgrade the operator, then `spec.kafka.version`, and only then `metadataVersion`. Our new build changed all three at the same time. Our updater rolls back when a stage fails, and going back to an older Kafka version is harder once the metadata version has moved. Next time we will raise it in a later release.

### Two environments, one set of custom resources

Both environments use the same Helm chart with a different values overlay.
The chart renders a `Kafka` resource, one `KafkaNodePool`, dozens of `KafkaTopic` and `KafkaUser` resources, and a `KafkaConnect` cluster with one `KafkaConnector`.

| | Single host | Multi-node |
|---|---|---|
| Kubernetes | k3s, one node | Customer cluster, three to five worker nodes |
| Kafka nodes | 3 (broker + controller) | 3 (broker + controller) |
| Pod anti-affinity | Preferred | Required, by hostname |
| Storage | `local-path` on the host disk | Customer-provided `StorageClass` |
| Default replication factor / `min.insync.replicas` | 3 / 2 | 3 / 2 |

The `Kafka` resource, the topics and the users are identical.
The main differences are in the `KafkaNodePool`: the scheduling rule, the storage class and the sizes.
This is the multi-node version, trimmed:

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaNodePool
metadata:
  name: broker
  labels:
    strimzi.io/cluster: kafka
spec:
  replicas: 3
  roles:
    - broker
    - controller
  storage:
    type: persistent-claim
    size: 20Gi
    deleteClaim: false
    # Single host: class: local-path
    # Multi-node: no class, so the cluster's default is used
  resources:
    requests:
      cpu: 500m
      memory: 1536Mi
    limits:
      cpu: "2"
      memory: 5Gi
  template:
    pod:
      affinity:
        podAntiAffinity:
          # Single host: the same rule, with a weight, under
          # preferredDuringSchedulingIgnoredDuringExecution
          requiredDuringSchedulingIgnoredDuringExecution:
            - labelSelector:
                matchLabels:
                  strimzi.io/pool-name: broker
              topologyKey: kubernetes.io/hostname
```

On the single host, the preferred rule lets all three pods run on the one node.
On a multi-node cluster, a pod stays `Pending` rather than share a node with another broker.

The `Kafka` resource is the same in both places:

```yaml
apiVersion: kafka.strimzi.io/v1
kind: Kafka
metadata:
  name: kafka
spec:
  kafka:
    version: 4.3.1
    metadataVersion: 4.3-IV0
    listeners:
      - name: internal
        port: 9092
        type: internal
        tls: true
        authentication:
          type: tls
        configuration:
          brokerCertChainAndKey:
            secretName: kafka-broker-tls
            certificate: tls.crt
            key: tls.key
    authorization:
      type: simple
    config:
      auto.create.topics.enable: "false"
      default.replication.factor: 3
      min.insync.replicas: 2
      offsets.topic.replication.factor: 3
      transaction.state.log.replication.factor: 3
      transaction.state.log.min.isr: 2
  clusterCa:
    generateCertificateAuthority: false
  clientsCa:
    generateCertificateAuthority: false
  entityOperator:
    topicOperator: {}
    userOperator: {}
```

Automatic topic creation is off.
The Topic Operator and User Operator create everything from the resources in the chart, so every installation has the same topics and permissions, and nobody has to run `kafka-topics.sh` on site.

#### What three nodes on one host are good for

Three nodes on one host are not high availability.
They do help with:

* **A single broker failing.** The other two still form a controller quorum and still satisfy `min.insync.replicas: 2`, so producers using `acks=all` keep working.
* **Rolling updates.** The Cluster Operator restarts one node at a time, and checks the controller quorum and the partition replicas first.
* **Testing.** Topics, clients and failure handling behave the same in both shapes.

They do not help if the host fails, if its disk fails, or if the power goes out.
All three volumes are on the same disk, so replication triples the writes without making the data safer against losing that disk.
Customers who need to survive a node failure need the multi-node cluster.

Because of this, we don't keep the only copy of important state in Kafka.
For example, jobs are stored in PostgreSQL, and workers check it regularly, so a lost Kafka message delays a job but does not lose it.

### Certificates and the service mesh

**We use our own certificate authorities.**
They come from our PKI, through cert-manager, so we set `generateCertificateAuthority: false`.
A small job in our chart copies the CA Secrets into the [format that Strimzi expects](https://strimzi.io/docs/operators/latest/deploying.html#installing-your-own-ca-certificates-str), and raises the generation annotations only when the content has really changed.
If you start today, look at the [cert-manager integration](https://strimzi.io/blog/2026/12/23/cert-manager-with-strimzi/) first.
It is in Early Access and could replace a job like ours.
Each of our services has its own `KafkaUser` with `tls-external` authentication, so Strimzi manages the ACLs and our PKI issues the client certificates.

**We keep Strimzi's pods out of the service mesh.**
The rest of our platform runs in an Istio ambient mesh with strict mutual TLS.
With the Kafka pods inside it, the KRaft controllers never formed a quorum on a fresh install, and the Cluster Operator could not reach the Kafka Connect REST API.
Kafka traffic already uses TLS, so we added the label `istio.io/dataplane-mode: none` through the `template` sections of the custom resources.
The Connect REST API is plain HTTP, so there we rely on the network policy that Strimzi generates to limit who can reach it.

### What the operator can't do

Strimzi takes care of topics, ACLs and rolling restarts, but some things we still had to handle ourselves.

Nobody on site watches the status of the `Kafka` resource.
So we show broker health, consumer lag and disk usage on the product's own health dashboard.

The operator also can't stop a disk from filling up.
With `local-path`, `size: 20Gi` is not even enforced, so retention and segment sizes are the real limits.
Kafka deletes only closed segments, so a partition can hold an active segment and one that has just closed.
For a topic with 40 partitions and 256 MiB segments, that is 20 GiB, which was our whole volume.
We now set `segment.bytes`, `segment.ms` and `retention.bytes` in the `KafkaTopic` resources for high-volume topics.

And it can't repair files on disk after a power loss (see below).

### What else broke

#### Rolling updates that never happened

We added egress network policies for every Kafka-related pod.
The Cluster Operator's policy allowed port 9091 on the Kafka nodes, but not 9090, which the KRaft controllers use.
On one multi-node cluster, the installation worked and Kafka ran for days without errors.

The problem appeared only when the first change needed a rolling restart.
The operator logged `Error determining the active controller` and kept postponing the restart.
There was no obvious failure. The change just never took effect.

Strimzi's generated network policies cover ingress only.
If you restrict egress, the Cluster Operator needs ports 9090 and 9091 on the Kafka nodes, and also 8443 for the Kafka Agent, which it asks about nodes that are not ready.
The Kafka nodes also need to reach the Kubernetes API to read their certificates.

#### Power loss and a lost quorum

We found this one during testing, before the release.
All the virtual machines of a multi-node test cluster stopped without a clean shutdown at almost the same time, under heavy load.
For Kafka, that is the same as a power loss.
Kubernetes recovered, but two of the three brokers did not start again.
They stopped with `Malformed line in checkpoint file` for `replication-offset-checkpoint`, and the file contained only NUL bytes.
Kafka syncs this file to disk before it replaces the old one, so we suspect the storage below the virtual machines, but we have not been able to prove it.
A similar problem is reported in [KAFKA-4071](https://issues.apache.org/jira/browse/KAFKA-4071), which is still open.

What made it worse was the combined roles.
Every node was both broker and controller, so losing two brokers also meant losing two of the three controllers.
The third node was healthy, but it could not do anything without a quorum.
Restarting the pods does not help in this situation, because the damaged file is still there.

We now have a small workaround that moves the damaged file aside before Kafka starts, and Kafka creates a new one.
It depends on Strimzi internals, so I don't recommend copying it.
If you have solved this in a better way, I would like to know.

### What we would do differently

* Update the CRDs, the RBAC rules and the operator together, and let the build fail if they don't match.
* Test a rolling update after every network policy change. Our installations worked fine while rolling updates were broken.
* Look at dedicated controllers for multi-node clusters. In our power loss case, the damaged file belonged to the brokers, so separate controllers should have kept the metadata quorum, and the repaired brokers could have rejoined. Most writes would still have failed with two of three brokers down.
* Test power loss, including the storage below the virtual machines.
