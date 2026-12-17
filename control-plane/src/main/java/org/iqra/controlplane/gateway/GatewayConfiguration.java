package org.iqra.controlplane.gateway;

import org.iqra.controlplane.security.ServiceSignatures;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
class GatewayConfiguration {
    @Bean
    @ConditionalOnProperty("IQRA_GATEWAY_ORIGIN")
    GatewayClient gatewayClient(ServiceSignatures signatures,
                                @Value("${IQRA_GATEWAY_ORIGIN}") String origin,
                                @Value("${IQRA_GATEWAY_ACCESS_ID:}") String accessId,
                                @Value("${IQRA_GATEWAY_ACCESS_SECRET:}") String accessSecret) {
        return new GatewayClient(origin, signatures, accessId, accessSecret);
    }
}
