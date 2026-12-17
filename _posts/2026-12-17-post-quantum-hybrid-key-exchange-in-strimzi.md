---
layout: post
title: "Getting ready for the quantum era: Post-Quantum Hybrid Key Exchange in Strimzi"
date: 2026-12-17
author: paolo_patierno
---

Security has always been a first-class concern for Strimzi.
TLS encryption, mTLS authentication, certificate management, the [integration with cert-manager](https://github.com/strimzi/proposals/blob/main/100-external-certificate-manager.md) to let an external certificate manager issue the certificates and, more recently, [configurable security for internal cluster communication](https://strimzi.io/blog/2026/09/22/beyond-mtls-configurable-security-for-internal-apache-kafka-cluster-communication/) are all part of that story.
The next chapter is about preparing Apache Kafka on Kubernetes for the post-quantum era.

In this post we explain why Post-Quantum Cryptography (PQC) matters right now, what Strimzi is doing about it, and what you should do on the client side to be ready.

<!--more-->

### Why now?

Quantum computers capable of breaking today's public-key cryptography do not exist yet.
So why worry now?
Because of the so-called **"Harvest Now, Decrypt Later" (HNDL)** attacks.
An adversary can record encrypted traffic today, store it, and decrypt it once the capability becomes available.
If your data will still have value in ten or fifteen years, the clock has already started.
Kafka clusters often carry exactly this kind of data: financial transactions, personal information, telemetry, and so on.

This is why regulators and standardization bodies have been pushing organizations to start the transition:

* [NIST](https://www.nist.gov/cybersecurity-and-privacy/what-post-quantum-cryptography) standardized the key-encapsulation mechanism `ML-KEM` ([FIPS 203](https://csrc.nist.gov/pubs/fips/203/final)) and encourages organizations to begin the transition immediately.
* The [CNSA 2.0](https://media.defense.gov/2025/May/30/2003728741/-1/-1/0/CSA_CNSA_2.0_ALGORITHMS.PDF) from the NSA expects the transition to quantum-resistant algorithms to be complete by 2035 for National Security Systems.
* The [EU Coordinated Roadmap](https://digital-strategy.ec.europa.eu/en/policies/post-quantum-cryptography) asks all Member States to start transitioning to PQC by the end of 2026.

#### AI improvements have made it more urgent

As AI models improve, the threat to security increases, but this threat has gotten even greater in the past week or so.
On December 5th 2026 Anthropic and OpenAI published a [joint statement](https://www.anthropic.com/news/joint-statement-cryptography) saying that, while testing unreleased models, their researchers separately found weaknesses in some of the cryptography that protects the internet.
They reported that these findings do not pose an immediate threat to the public, however, since the findings do not affect NIST's post-quantum standards, they support the US government's call to speed up the move to post-quantum cryptography.
Both companies are also bringing forward the migration of their own systems to the first half of 2027.

On the government side, the NSA [advises National Security Systems owners, operators and vendors to immediately accelerate the transition to PQC](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/).
The announcement ties this to the recent responsible disclosures made to the US government, together with the existing concerns about quantum computing, and points out that adversaries are already collecting encrypted information to decrypt once the capabilities become available.
It also published an advisory, [Immediate Actions to Push Toward Post-Quantum](https://media.defense.gov/2026/Dec/01/2004039413/-1/-1/0/CSA_Immediate_Actions_Push_Toward_PQC.PDF), whose first recommended step is to inventory cryptographic algorithm usage.

Of course, rumors followed quickly, including claims that AI had broken RSA-2048.
Nothing in the official statements says that, and the rumors remain unconfirmed.
But recent events are a useful reminder that "Harvest Now, Decrypt Later" is the real threat, whatever the trigger.
The conclusion is the same: cryptography can be weakened by advances we do not see coming, and migrating takes years, so **start the migration now**.

### What is Post-Quantum Hybrid Key Exchange?

A TLS connection works in two phases: first the peers use a handshake to agree on a shared key, then they use that key to encrypt traffic with a fast symmetric cipher.
The symmetric part is in good shape against quantum computers.
The weak link is the **key exchange**, which relies on classical algorithms such as `ECDHE` and `X25519`.
An attacker who recorded the handshake could one day recompute the shared key and decrypt the entire session.

The replacement is `ML-KEM`, a Key Encapsulation Mechanism based on lattice problems.
Because lattice cryptography is less battle-tested than elliptic curves, the recommended approach for TLS 1.3 is a **hybrid** one: run a classical and a post-quantum key exchange side by side, and combine their outputs.
With the `x25519mlkem768` named group, the session key stays secure as long as either `X25519` or `ML-KEM` holds.
Peers that do not support the hybrid group fall back transparently to classical key exchange, so nothing breaks during the transition.

On the Java side, this was delivered through [JEP 527](https://openjdk.org/jeps/527), which wires the hybrid groups into TLS 1.3 and places `x25519mlkem768` first in the default preference list.
It is available in Java 27 and, importantly for Strimzi, it is being backported to the Java 25 LTS through the OpenJDK 25.0.5 update (October 2026).

Note that this work covers **key exchange only**, which is what protects against HNDL attacks.
Post-quantum signatures and certificates (`ML-DSA`) are a separate and more invasive effort that will be addressed in a follow-up Strimzi proposal.

### What Strimzi is doing

Every TLS connection in a Strimzi-managed Kafka cluster, from broker-to-broker replication, to the operators, Cruise Control, Kafka Connect and the HTTP Bridge talking to the brokers, currently relies on classical key exchange.
The same applies to the external connections, such as your Kafka clients connecting to the cluster through the exposed listeners.
To address this, we opened a [dedicated GitHub issue](https://github.com/strimzi/strimzi-kafka-operator/issues/13166) to discuss how to support the hybrid key exchange across all these connections.
The discussion covered which connections are involved, which parts depend on Strimzi, on the JDK, or on upstream projects, and what level of control users should have.
The outcome was a [Strimzi proposal](https://github.com/strimzi/proposals/blob/main/159-post-quantum-hybrid-key-exchange.md), now approved, that describes the plan in detail, which was then broken down into smaller work items for implementation.
It is made of two complementary changes: updating the container images to Java 25, and enforcing TLS 1.3 on the Kafka listeners through a Gatekeeper plugin.

#### Java 25 container images

Starting with the latest Strimzi 1.4.0, the container images are based on Java 25, including the JEP 527 backport.
This is a runtime update only: no configuration is needed, and nothing changes in how you deploy Strimzi.
All the JVM-based components benefit from it automatically:

* Cluster Operator, Topic Operator and User Operator
* Kafka brokers and controllers
* Kafka Connect and Kafka MirrorMaker 2
* HTTP Bridge
* Cruise Control
* Drain Cleaner
* MQTT Bridge

The JVM now offers `x25519mlkem768` first, so whenever both peers support it, it gets negotiated.
This covers broker-to-broker replication, controller communication, the operators talking to Kafka, the Kafka Agent and Cruise Control, and the connections from Connect, MirrorMaker 2 and the HTTP Bridge to the Kafka cluster.
It also covers the external listeners used by your own Kafka clients: the brokers offer the hybrid key exchange there as well, and it is negotiated whenever the client supports it too, as described in the client-side section below.

Two other pieces of the stack are covered as well:

* The **Kubernetes API server** has negotiated `x25519mlkem768` by default since Kubernetes 1.33.
  The Fabric8 Kubernetes client used by the operators relies on the JDK's TLS implementation, so with Java 25 the operators' connection to the API server uses the hybrid key exchange too.
* The **Kafka Exporter** is a Go binary, independent of the JVM. Go 1.24 and later enable the hybrid key exchange by default, and the [Kafka Exporter 1.12.0](https://github.com/danielqsj/kafka_exporter/releases/tag/v1.12.0) release shipped with Strimzi 1.4.0 is built with Go 1.27.4, so its connection to the Kafka cluster can negotiate it as well.

If you build your own custom images, for example on top of Alpine or Chainguard, they need a JDK that includes JEP 527 (Java 25.0.5 or later, or Java 27 and later) to get this behavior.
Strimzi keeps working with older JDKs, but connections fall back to classical key exchange.

#### Next step: enforcing TLS 1.3

The hybrid key exchange is part of TLS 1.3 only.
Today, the Kafka listeners accept both TLS 1.2 and TLS 1.3 by default, so that older clients can keep connecting.
Depending on the client, a connection can end up in one of three situations:

* a client limited to TLS 1.2 connects with no post-quantum protection at all.
* a client using TLS 1.3 without hybrid key exchange support connects with classical key exchange.
* a client using TLS 1.3 with hybrid key exchange support, such as a Java client on Java 25.0.5 or later, negotiates `x25519mlkem768`.

TLS 1.2 is what stands in the way of a full migration: as long as it is accepted, the first case remains possible.

To close that gap, Strimzi will ship a [Gatekeeper](https://github.com/strimzi/proposals/blob/main/144-Strimzi-Gatekeeper-plugin-system.md) plugin that sets `ssl.protocol` and `ssl.enabled.protocols` to `TLSv1.3` on `Kafka`, `KafkaConnect`, `KafkaMirrorMaker2` and `KafkaBridge` resources, unless you have set those values explicitly.
The rollout is gradual, to give everyone time to prepare:

| Release | Plugin status |
|---------|---------------|
| 1.4.0   | Not available. The release notes warn that TLS 1.3 will be enforced from 1.6.0. |
| 1.5.0   | Available, but not enabled by default. You can opt in. |
| 1.6.0   | Enabled by default. You can opt out. |

The plugin is not available yet, so there is nothing to configure today.
We will publish a dedicated blog post with all the details when it lands in Strimzi 1.5.0.

### What you should do: the client side

Since the Strimzi side is handled by the new images, the actions that matter for you are on the **client** side.
With the TLS 1.3 enforcement coming in Strimzi 1.6.0, now is a good time to:

1. **Make sure your clients support TLS 1.3.** Once the plugin is enabled by default, clients that only support TLS 1.2 will be rejected by the Kafka listeners.
2. **Move your Java clients to a JDK with JEP 527**, which means Java 25.0.5 or later, or Java 27 and later. Clients on older JDKs keep working, but they negotiate classical key exchange.
3. **Check your non-Java clients.** Their ability to use the hybrid key exchange depends on the TLS library they are built on. For example, Go 1.24+ enables it by default.

Clients that support TLS 1.3 but not `ML-KEM` will still connect normally.
Only the clients that are limited to TLS 1.2 will be affected when the enforcement kicks in.

### Verifying the negotiated key exchange

How do you know your connection is really using the hybrid key exchange?
The cipher suite shown in an `SSLSession` only describes the symmetric part, and the Java API does not tell you which named group was selected.
Java 28 will add [an API to read the negotiated named group](https://paolopatierno.dev/posts/2026-11-30-post-quantum-tls-observability-java/), but until then the place to look is the TLS handshake itself.

You can ask the JVM to log it with the `javax.net.debug` system property, for example by running your client with:

```
-Djavax.net.debug=ssl:handshake
```

In the `ClientHello`, the `supported_groups` extension lists the named groups the client offers.
With JEP 527, `X25519MLKEM768` comes first, ahead of the classical groups.
In the `ServerHello`, the `key_share` extension shows which group the server chose.
If you see `X25519MLKEM768` there, the session keys were derived using the hybrid exchange.
If you see `x25519` instead, one of the two peers fell back to classical key exchange.

The same property can be enabled on the Strimzi components as well, using `jvmOptions` in the custom resources.
For example, on the brokers and controllers it can be set in a `KafkaNodePool`:

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaNodePool
metadata:
  name: broker
  labels:
    strimzi.io/cluster: my-cluster
spec:
  # ...
  jvmOptions:
    javaSystemProperties:
      - name: javax.net.debug
        value: "ssl:handshake"
```

The `jvmOptions` property is available in other resources too, such as `cruiseControl` in the `Kafka` custom resource, so you can inspect the handshakes of the connections handled by those components.

The handshake output is verbose, so it is best used on a test environment rather than in production.
For a deeper dive into verifying the key exchange used in Java applications, including how to break the handshake on purpose with `jdk.tls.namedGroups` to prove that the hybrid group is really in use, have a look at the [Post-Quantum TLS made easy in Java: Hybrid Key Exchange in action](https://paolopatierno.dev/posts/2026-10-19-post-quantum-tls-java/) post on one of our maintainers' personal blog.

### What's next

This is only the beginning of the PQC journey for Strimzi:

* **Per-listener named groups.** Apache Kafka [KIP-1376](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/451974516/KIP-1376+Support+setting+TLS+named+groups) proposes a new `ssl.named.groups` configuration with per-listener overrides.
  Once it is available, Strimzi will expose it on the external listeners of the `Kafka` custom resource ([#13332](https://github.com/strimzi/strimzi-kafka-operator/issues/13332)).
  This will let you enforce PQC-only connections, restrict to classical groups for testing, or prefer a different hybrid group such as `secp384r1mlkem1024`.
* **The TLS 1.3 enforcement plugin** ([#13331](https://github.com/strimzi/strimzi-kafka-operator/issues/13331)), arriving in Strimzi 1.5.0 as described above.
* **Post-quantum signatures and certificates**, which will have their own proposal once hybrid key exchange is in place.

### Conclusion

Protecting your data against "Harvest Now, Decrypt Later" attacks does not need a big-bang migration, and with Strimzi 1.4.0 the first step is already in place without any action from you.
The next step is making sure your Kafka clients support TLS 1.3 and run on a JDK with hybrid key exchange.

As always, we would love to hear from you.
If you try this out on your clusters, or you have feedback on the plan, join the discussion on [GitHub](https://github.com/strimzi/strimzi-kafka-operator/issues/13166) or reach out to us on the [CNCF Slack](https://slack.cncf.io/) `#strimzi` channel.
