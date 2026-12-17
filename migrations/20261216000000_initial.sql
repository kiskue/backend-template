-- Made by db:sync on 2026-12-17 03:14 UTC. Review it like code.
-- Once this file has run on another database, don't edit it. Make a new change instead.

CREATE TABLE `{{audit}}`.`audit_logs` (
  `seq` bigint UNSIGNED NOT NULL AUTO_INCREMENT,
  `occurredAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `actorType` varchar(10) NOT NULL,
  `actorId` varchar(64) NULL,
  `action` varchar(60) NOT NULL,
  `entity` varchar(64) NULL,
  `entityId` varchar(100) NULL,
  `changes` json NULL,
  `details` json NULL,
  `ip` varchar(45) NULL,
  `userAgent` varchar(255) NULL,
  `requestId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `apiVersion` varchar(5) NULL,
  `sessionId` char(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  INDEX `IDX_48abb73a684410b7bf679c24c1` (`occurredAt`),
  INDEX `IDX_438d6fa3d75125811d7b3b1b4d` (`action`, `seq`),
  INDEX `IDX_ca62208d033bddf0d269cfce2b` (`actorId`, `seq`),
  INDEX `IDX_80da956e931f9c0f2acc41d4f2` (`entity`, `entityId`, `seq`),
  PRIMARY KEY (`seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `{{audit}}`.`audit_digests` (
  `id` int UNSIGNED NOT NULL AUTO_INCREMENT,
  `fromSeq` bigint UNSIGNED NOT NULL,
  `toSeq` bigint UNSIGNED NOT NULL,
  `entries` int UNSIGNED NOT NULL,
  `lastAt` datetime(3) NOT NULL,
  `entriesHash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `signature` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `keyId` varchar(20) NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `expiredAt` datetime(3) NULL,
  `expirySignature` char(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  UNIQUE INDEX `IDX_c507a4f1c79fb0671dea766e26` (`fromSeq`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `users` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `email` varchar(254) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `name` varchar(100) NOT NULL,
  `status` varchar(10) NOT NULL,
  `passwordHash` varchar(255) NULL,
  `mfaSecret` varchar(255) NULL,
  `mfaEnabledAt` datetime(3) NULL,
  `mfaLastStep` int UNSIGNED NULL,
  `lastLoginAt` datetime(3) NULL,
  UNIQUE INDEX `IDX_97672ac88f789774dd47f7c8be` (`email`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `one_time_links` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `purpose` varchar(20) NOT NULL,
  `email` varchar(254) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `tokenHash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `expiresAt` datetime(3) NOT NULL,
  INDEX `IDX_1c3418db87754998da27287376` (`expiresAt`),
  INDEX `IDX_a0003d75a63a448504ce127f7d` (`email`, `purpose`),
  UNIQUE INDEX `IDX_fc7818a12cee6c8520a65b4e3c` (`tokenHash`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `recovery_codes` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `userId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `codeHash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  UNIQUE INDEX `IDX_8ee959087728f17dac81cb93dd` (`userId`, `codeHash`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `sessions` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `userId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `client` varchar(6) NOT NULL,
  `device` varchar(80) NOT NULL,
  `ip` varchar(45) NULL,
  `rotation` int UNSIGNED NOT NULL,
  `salt` char(32) NOT NULL,
  `rotatedAt` datetime(3) NOT NULL,
  `retryKeyHash` char(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  `expiresAt` datetime(3) NOT NULL,
  `mfaAt` datetime(3) NULL,
  `endedAt` datetime(3) NULL,
  `endReason` varchar(20) NULL,
  INDEX `IDX_50762206f116cd47d1c3fec396` (`expiresAt`),
  INDEX `IDX_776cc3871f1b6d8696baa28f77` (`userId`, `endedAt`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `files` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `name` varchar(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `originalName` varchar(200) NOT NULL,
  `size` int UNSIGNED NOT NULL,
  `width` smallint UNSIGNED NULL,
  `height` smallint UNSIGNED NULL,
  `fingerprint` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  INDEX `IDX_2901752f1d771f97a8bb45cb4c` (`createdAt`),
  UNIQUE INDEX `IDX_332d10755187ac3c580e21fbc0` (`name`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `documents` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `userId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `title` varchar(150) NOT NULL,
  `fileId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  UNIQUE INDEX `IDX_27f4230372010337b40536bb76` (`fileId`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `notifications` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `userId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `category` varchar(20) NOT NULL,
  `texts` json NOT NULL,
  `screen` varchar(40) NOT NULL,
  `targetId` char(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  `readAt` datetime(3) NULL,
  INDEX `IDX_831a5a06f879fb0bebf8965871` (`createdAt`),
  INDEX `IDX_eb224d6d3acf40220d84a63720` (`userId`, `readAt`),
  INDEX `IDX_1522e4df81368fd2f83d90fc9a` (`userId`, `id`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `push_devices` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `userId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `sessionId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `deviceId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `platform` varchar(7) NOT NULL,
  `appVersion` varchar(40) NOT NULL,
  `language` varchar(5) NOT NULL,
  `pushToken` varchar(1000) NOT NULL,
  `tokenHash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  UNIQUE INDEX `IDX_81951f31d465707f5f701f0119` (`userId`, `deviceId`),
  UNIQUE INDEX `IDX_07234224c1b5dcbc427f5ccd9b` (`sessionId`),
  UNIQUE INDEX `IDX_911fe4468b62c623b30060f8b1` (`tokenHash`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `muted_categories` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `userId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `category` varchar(20) NOT NULL,
  UNIQUE INDEX `IDX_b6fcb35aa73a67abce1db37e58` (`userId`, `category`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `products` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `name` varchar(150) NOT NULL,
  `description` text NOT NULL,
  `price` bigint UNSIGNED NOT NULL,
  `currency` char(3) NOT NULL,
  `imageId` char(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  INDEX `IDX_4c9fb58de893725258746385e1` (`name`),
  UNIQUE INDEX `IDX_e8c788030f2c88cbccf6965328` (`imageId`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `orders` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `userId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `status` varchar(10) NOT NULL,
  `total` bigint UNSIGNED NOT NULL,
  `currency` char(3) NOT NULL,
  `paidAt` datetime(3) NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `order_items` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `orderId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `productId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `name` varchar(150) NOT NULL,
  `price` bigint UNSIGNED NOT NULL,
  `quantity` smallint UNSIGNED NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `payments` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `claimedUntil` datetime(3) NULL,
  `attempts` smallint UNSIGNED NOT NULL DEFAULT '0',
  `payableType` varchar(40) NOT NULL,
  `payableId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `userId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `provider` varchar(40) NOT NULL,
  `amount` bigint UNSIGNED NOT NULL,
  `currency` char(3) NOT NULL,
  `status` varchar(10) NOT NULL,
  `openSlot` tinyint UNSIGNED NULL,
  `expiresAt` datetime(3) NOT NULL,
  `checkoutId` varchar(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  `checkoutUrl` varchar(2048) NULL,
  `paidAt` datetime(3) NULL,
  `paidAmount` bigint UNSIGNED NULL,
  `paidCurrency` char(3) NULL,
  `refundedAmount` bigint UNSIGNED NOT NULL DEFAULT '0',
  `problem` varchar(20) NULL,
  `resolution` varchar(200) NULL,
  INDEX `IDX_d179ea75557a5460a200b882c4` (`problem`),
  INDEX `IDX_e45104c70242c33f6407d1998d` (`openSlot`, `expiresAt`),
  UNIQUE INDEX `IDX_a7ea5b9aa0dc727d4155a7cb40` (`payableType`, `payableId`, `openSlot`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `refunds` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `claimedUntil` datetime(3) NULL,
  `attempts` smallint UNSIGNED NOT NULL DEFAULT '0',
  `paymentId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `amount` bigint UNSIGNED NOT NULL,
  `reason` varchar(200) NOT NULL,
  `status` varchar(10) NOT NULL,
  `providerId` varchar(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  `userId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  INDEX `IDX_90c78d3c32a3346772edf34e73` (`status`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `payment_events` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `provider` varchar(40) NOT NULL,
  `eventId` varchar(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `type` varchar(100) NOT NULL,
  `reference` varchar(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  `handledAt` datetime(3) NULL,
  INDEX `IDX_0ea34aa5500f0b7d0e085628eb` (`handledAt`, `createdAt`),
  UNIQUE INDEX `IDX_d613714465e8def8183f27f071` (`provider`, `eventId`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `roles` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `name` varchar(40) NOT NULL,
  `description` varchar(200) NOT NULL,
  `requiresMfa` tinyint NOT NULL,
  `builtIn` tinyint NOT NULL,
  UNIQUE INDEX `IDX_648e3f5447f725579d7d4ffdfb` (`name`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `role_permissions` (
  `roleId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `permission` varchar(60) NOT NULL,
  PRIMARY KEY (`roleId`, `permission`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `user_roles` (
  `userId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `roleId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (`userId`, `roleId`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `slide_decks` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `claimedUntil` datetime(3) NULL,
  `attempts` smallint UNSIGNED NOT NULL DEFAULT '0',
  `fileId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `userId` char(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  `status` varchar(10) NOT NULL,
  `conversionId` char(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  `problem` varchar(30) NULL,
  `errors` smallint UNSIGNED NOT NULL DEFAULT '0',
  INDEX `IDX_afa23a5285b89b92cf4149a092` (`status`),
  UNIQUE INDEX `IDX_2886b0691fc2379b2a09d2203e` (`fileId`),
  UNIQUE INDEX `IDX_d84baebe3c018687fec14c425b` (`conversionId`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `idempotency_keys` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `userId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `keyHash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `requestHash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `busyUntil` datetime(3) NULL,
  `status` smallint UNSIGNED NULL,
  `answer` mediumtext NULL,
  UNIQUE INDEX `IDX_6c0103916cb480a42006b8faf9` (`userId`, `keyHash`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `job_runs` (
  `id` int UNSIGNED NOT NULL AUTO_INCREMENT,
  `name` varchar(60) NOT NULL,
  `startedAt` datetime(3) NOT NULL,
  `finishedAt` datetime(3) NOT NULL,
  `status` varchar(10) NOT NULL,
  `details` json NULL,
  `error` text NULL,
  INDEX `IDX_2df04299fad6128159a2f74c5e` (`startedAt`),
  INDEX `IDX_4c7f681d5580eafe21120cc1f6` (`name`, `startedAt`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `outbox_messages` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `type` varchar(60) NOT NULL,
  `payload` mediumtext NOT NULL,
  `attempts` tinyint UNSIGNED NOT NULL,
  `requestId` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `runAt` datetime(3) NOT NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `queuedAt` datetime(3) NULL,
  `failedAt` datetime(3) NULL,
  `error` text NULL,
  INDEX `IDX_108d442660c7ea4a7b3f86ae7e` (`failedAt`, `queuedAt`),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

ALTER TABLE `recovery_codes` ADD CONSTRAINT `FK_5ab5f51b1ca8fcc0073d76fd3d9` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `sessions` ADD CONSTRAINT `FK_57de40bc620f456c7311aa3a1e6` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `documents` ADD CONSTRAINT `FK_e300b5c2e3fefa9d6f8a3f25975` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `documents` ADD CONSTRAINT `FK_27f4230372010337b40536bb76d` FOREIGN KEY (`fileId`) REFERENCES `files`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `notifications` ADD CONSTRAINT `FK_692a909ee0fa9383e7859f9b406` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `push_devices` ADD CONSTRAINT `FK_22a1b129dd4362e82805c087853` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `muted_categories` ADD CONSTRAINT `FK_4b7b3dcf4a2b1d0c1b231a7b951` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `products` ADD CONSTRAINT `FK_e8c788030f2c88cbccf6965328c` FOREIGN KEY (`imageId`) REFERENCES `files`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `orders` ADD CONSTRAINT `FK_151b79a83ba240b0cb31b2302d1` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `order_items` ADD CONSTRAINT `FK_f1d359a55923bb45b057fbdab0d` FOREIGN KEY (`orderId`) REFERENCES `orders`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `order_items` ADD CONSTRAINT `FK_cdb99c05982d5191ac8465ac010` FOREIGN KEY (`productId`) REFERENCES `products`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `payments` ADD CONSTRAINT `FK_d35cb3c13a18e1ea1705b2817b1` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `refunds` ADD CONSTRAINT `FK_a276dea330e561499e4a6e1b309` FOREIGN KEY (`paymentId`) REFERENCES `payments`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `refunds` ADD CONSTRAINT `FK_be8d9d517a91f237ba098909c16` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `role_permissions` ADD CONSTRAINT `FK_b4599f8b8f548d35850afa2d12c` FOREIGN KEY (`roleId`) REFERENCES `roles`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `user_roles` ADD CONSTRAINT `FK_472b25323af01488f1f66a06b67` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE `user_roles` ADD CONSTRAINT `FK_86033897c009fcca8b6505d6be2` FOREIGN KEY (`roleId`) REFERENCES `roles`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
