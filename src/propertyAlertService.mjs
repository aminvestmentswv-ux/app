import {
  applySmsKeyword,
  assertDeliveryGate,
  confirmSubscription,
  createPendingSubscription,
  deriveVerifiedListingEvents,
  normalizeUsPhone,
  planOutboxDeliveries,
  unsubscribeSubscription,
  validateSubscriptionRequest,
} from './propertyAlertBackend.mjs';

function iso(value) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function requiredDependency(value, name) {
  if (!value) throw new TypeError(`${name} is required`);
  return value;
}

export function createPropertyAlertService({
  store,
  cryptography,
  providers,
  clock = () => new Date(),
  verificationTtlMs = 24 * 60 * 60 * 1000,
  deliveryGates = {},
}) {
  requiredDependency(store, 'store');
  requiredDependency(cryptography, 'cryptography');
  requiredDependency(providers, 'providers');

  async function recordUnsubscribe(subscription, {at, reason, source, action = 'unsubscribed'}) {
    const updated = unsubscribeSubscription(subscription, {
      unsubscribedAt: at,
      reason,
      source,
    });
    await store.transaction(async transaction => {
      await transaction.updateSubscription(updated);
      await transaction.appendConsentEvent({
        subscriptionId: updated.id,
        action,
        occurredAt: at,
        source,
      });
      await transaction.cancelQueuedDeliveries(updated.id);
      await transaction.cancelVerificationMessages(updated.id);
    });
    return true;
  }

  return {
    async ready() {
      return deliveryGates.storageVerified === true && await store.ready();
    },

    async requestSubscription(input, context = {}) {
      const request = validateSubscriptionRequest(input);
      if (request.scope === 'property' &&
          !(await store.isVerifiedProperty(request.propertyId))) {
        throw new Error('property is not in the verified inventory');
      }

      const id = cryptography.randomId();
      const verificationToken = cryptography.randomToken();
      const managementToken = cryptography.randomToken();
      const now = iso(clock());
      const destinationHash = await cryptography.hash(request.destination);
      const pending = createPendingSubscription(request, {
        id,
        destinationHash,
        destinationCiphertext: await cryptography.encrypt(request.destination),
        verificationTokenHash: await cryptography.hash(verificationToken),
        verificationTokenCiphertext: await cryptography.encrypt(verificationToken),
        managementTokenHash: await cryptography.hash(managementToken),
        managementTokenCiphertext: await cryptography.encrypt(managementToken),
        consentedAt: now,
        source: context.source ?? 'buyer-app',
        sourceIpHash: context.sourceIp ? await cryptography.hash(context.sourceIp) : null,
        userAgentHash: context.userAgent ? await cryptography.hash(context.userAgent) : null,
      });

      await store.transaction(async transaction => {
        const persisted = await transaction.replacePendingSubscription(pending);
        await transaction.appendConsentEvent({
          subscriptionId: persisted.id,
          action: 'requested',
          occurredAt: now,
          consentVersion: pending.consentVersion,
          consentText: pending.consentText,
          source: pending.source,
          sourceIpHash: pending.sourceIpHash,
          userAgentHash: pending.userAgentHash,
        });
        if (persisted.verificationRequired !== false) {
          await transaction.enqueueVerification({
            subscriptionId: persisted.id,
            channel: pending.channel,
            idempotencyKey: `verify:v1:${persisted.id}:${pending.verificationTokenHash}`,
            payloadCiphertext: await cryptography.encrypt(JSON.stringify({
              verificationToken,
              managementToken,
            })),
          });
        }
      });
      // No raw destination, tokens, or record-existence information leaves the service.
      return {status: 'pending-verification'};
    },

    async resolveVerifiedPropertyByAddress(address) {
      if (typeof address !== 'string' || !address.trim() || address.length > 500) return null;
      return store.resolveVerifiedPropertyByAddress(address.trim());
    },

    async confirmVerification(token) {
      if (typeof token !== 'string' || token.length < 32 || token.length > 512) return false;
      const tokenHash = await cryptography.hash(token);
      const subscription = await store.findByVerificationTokenHash(tokenHash);
      if (!subscription || subscription.status !== 'pending') return false;
      const nowDate = clock();
      if (nowDate.getTime() - new Date(subscription.consentedAt).getTime() > verificationTtlMs) {
        await recordUnsubscribe(subscription, {
          at: iso(nowDate),
          reason: 'verification-expired',
          source: 'verification-link',
          action: 'verification-expired',
        });
        return false;
      }
      const confirmed = confirmSubscription(subscription, iso(nowDate));
      await store.transaction(async transaction => {
        await transaction.updateSubscription(confirmed);
        await transaction.appendConsentEvent({
          subscriptionId: confirmed.id,
          action: 'verified',
          occurredAt: confirmed.verifiedAt,
          consentVersion: confirmed.consentVersion,
          consentText: confirmed.consentText,
          source: 'verification-link',
        });
        await transaction.cancelVerificationMessages(confirmed.id);
      });
      return true;
    },

    async unsubscribeByManagementToken(token) {
      if (typeof token !== 'string' || token.length < 32 || token.length > 512) return false;
      const subscription = await store.findByManagementTokenHash(await cryptography.hash(token));
      if (!subscription) return false;
      return recordUnsubscribe(subscription, {
        at: iso(clock()),
        reason: 'management-link',
        source: 'email-unsubscribe',
      });
    },

    async receiveSms(event) {
      if (!(await store.recordProviderEventOnce({
        eventId: event.eventId,
        channel: 'sms',
        eventType: 'inbound',
        payloadHash: await cryptography.hash(JSON.stringify(event)),
        receivedAt: iso(clock()),
      }))) return {status: 'duplicate'};

      const destinationHash = await cryptography.hash(normalizeUsPhone(event.from));
      const subscriptions = await store.findActiveByDestinationHash('sms', destinationHash);
      let changed = 0;
      for (const subscription of subscriptions) {
        const result = applySmsKeyword(subscription, event.text, iso(clock()));
        if (result.action === 'unsubscribe') {
          await recordUnsubscribe(subscription, {
            at: result.subscription.unsubscribedAt,
            reason: 'sms-stop-keyword',
            source: 'sms-provider-webhook',
            action: 'sms-stop',
          });
          changed += 1;
        }
      }
      return {status: 'processed', subscriptionsChanged: changed};
    },

    async receiveEmailEvent(event) {
      if (!(await store.recordProviderEventOnce({
        eventId: event.eventId,
        channel: 'email',
        eventType: event.type,
        payloadHash: await cryptography.hash(JSON.stringify(event)),
        receivedAt: iso(clock()),
      }))) return {status: 'duplicate'};
      if (!['unsubscribe', 'complaint', 'bounce'].includes(event.type)) return {status: 'ignored'};
      const subscription = await store.findSubscriptionById(event.subscriptionId);
      if (!subscription || subscription.channel !== 'email') return {status: 'not-found'};
      await recordUnsubscribe(subscription, {
        at: iso(clock()),
        reason: `email-${event.type}`,
        source: 'email-provider-webhook',
      });
      return {status: 'processed'};
    },

    async establishNoSendBaseline({
      currentProperties,
      publicationId,
      occurredAt,
      sourceUrl,
      inventoryHash,
    }) {
      if (await store.hasPublicationBaseline()) {
        throw new Error('publication baseline already exists');
      }
      return store.saveVerifiedPublication({
        publicationId,
        occurredAt,
        sourceUrl,
        inventoryHash,
        currentProperties,
        events: [],
        deliveries: [],
        baselineOnly: true,
      });
    },

    async processVerifiedPublication({
      previousProperties,
      currentProperties,
      publicationId,
      occurredAt,
      sourceUrl,
      inventoryHash,
    }) {
      const events = deriveVerifiedListingEvents({
        previousProperties,
        currentProperties,
        publicationVerified: true,
        publicationId,
        occurredAt,
      });
      const subscriptions = await store.listActiveSubscriptions();
      const deliveries = planOutboxDeliveries(subscriptions, events);
      return store.saveVerifiedPublication({
        publicationId,
        occurredAt,
        sourceUrl,
        inventoryHash,
        currentProperties,
        events,
        deliveries,
      });
    },

    async processCurrentVerifiedPublication({
      currentProperties, publicationId, occurredAt, sourceUrl, inventoryHash,
    }) {
      const previousProperties = await store.latestVerifiedProperties();
      if (!Array.isArray(previousProperties)) throw new Error('verified baseline is missing');
      return this.processVerifiedPublication({previousProperties, currentProperties,
        publicationId, occurredAt, sourceUrl, inventoryHash});
    },

    async deliverDue(limit = 25) {
      assertDeliveryGate({...deliveryGates,
        storageVerified: deliveryGates.storageVerified === true && await store.deliveryEnabled()});
      const claimed = await store.claimDeliveries(limit);
      const results = [];
      for (const delivery of claimed) {
        const subscription = await store.findSubscriptionById(delivery.subscriptionId);
        if (!subscription || subscription.status !== 'active' || subscription.unsubscribedAt) {
          await store.cancelDelivery(delivery.key, 'unsubscribed');
          results.push({key: delivery.key, status: 'cancelled'});
          continue;
        }
        try {
          const destination = await cryptography.decrypt(subscription.destinationCiphertext);
          const managementToken = await cryptography.decrypt(subscription.managementTokenCiphertext);
          const provider = providers[delivery.channel];
          if (!provider?.send) throw new Error('provider-unavailable');
          const result = await provider.send({
            destination,
            managementToken,
            delivery,
            idempotencyKey: delivery.key,
          });
          await store.markDeliverySent(delivery.key, result.messageId);
          results.push({key: delivery.key, status: 'sent'});
        } catch (error) {
          const category = error?.category ?? 'provider-error';
          if (category === 'delivery-unknown') {
            await store.markDeliveryUncertain(delivery.key);
            results.push({key: delivery.key, status: 'manual-review'});
          } else {
            await store.markDeliveryFailed(delivery.key, category);
            results.push({key: delivery.key, status: 'failed'});
          }
        }
      }
      return results;
    },

    async deliverVerifications(limit = 25) {
      assertDeliveryGate({...deliveryGates,
        storageVerified: deliveryGates.storageVerified === true && await store.deliveryEnabled()});
      const claimed = await store.claimVerifications(limit);
      const results = [];
      for (const item of claimed) {
        const subscription = await store.findSubscriptionById(item.subscriptionId);
        if (!subscription || subscription.status !== 'pending') {
          await store.markVerificationFailed(item.key, 'subscription-not-pending');
          results.push({key: item.key, status: 'failed'});
          continue;
        }
        try {
          const destination = await cryptography.decrypt(subscription.destinationCiphertext);
          const payload = JSON.parse(await cryptography.decrypt(item.payloadCiphertext));
          if (typeof payload.verificationToken !== 'string' ||
              typeof payload.managementToken !== 'string') throw new Error('invalid-request');
          const provider = providers[item.channel];
          if (!provider?.sendVerification) throw new Error('provider-unavailable');
          const result = await provider.sendVerification({
            destination, verificationToken: payload.verificationToken,
            managementToken: payload.managementToken, idempotencyKey: item.key,
          });
          await store.markVerificationSent(item.key, result.messageId);
          results.push({key: item.key, status: 'sent'});
        } catch (error) {
          const category = error?.category ?? 'provider-error';
          if (category === 'delivery-unknown') {
            await store.markVerificationUncertain(item.key);
            results.push({key: item.key, status: 'manual-review'});
          } else {
            await store.markVerificationFailed(item.key, category);
            results.push({key: item.key, status: 'failed'});
          }
        }
      }
      return results;
    },
  };
}
