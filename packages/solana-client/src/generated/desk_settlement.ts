/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/desk_settlement.json`.
 */
export type DeskSettlement = {
  "address": "7b65PDRrqdsUuuAfcyBytzRUEVWae8kegi5Fyp1qJx6j",
  "metadata": {
    "name": "deskSettlement",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "Atomic settlement program for allowlisted vaulted collectibles"
  },
  "instructions": [
    {
      "name": "advanceMinNonce",
      "discriminator": [
        67,
        92,
        58,
        49,
        192,
        111,
        97,
        17
      ],
      "accounts": [
        {
          "name": "makerState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  107,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "maker"
              }
            ]
          }
        },
        {
          "name": "maker",
          "signer": true,
          "relations": [
            "makerState"
          ]
        }
      ],
      "args": [
        {
          "name": "newMinNonce",
          "type": "u64"
        }
      ]
    },
    {
      "name": "cancelOffer",
      "discriminator": [
        92,
        203,
        223,
        40,
        92,
        89,
        53,
        119
      ],
      "accounts": [
        {
          "name": "maker",
          "writable": true,
          "signer": true
        },
        {
          "name": "cancelReceipt",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  97,
                  110,
                  99,
                  101,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "maker"
              },
              {
                "kind": "arg",
                "path": "offerHash"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "offerHash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "fillOffer",
      "discriminator": [
        83,
        15,
        200,
        85,
        160,
        80,
        164,
        61
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "taker",
          "writable": true,
          "signer": true
        },
        {
          "name": "maker",
          "relations": [
            "makerState"
          ]
        },
        {
          "name": "makerState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  107,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "maker"
              }
            ]
          }
        },
        {
          "name": "settlementAuthority",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  116,
                  104,
                  111,
                  114,
                  105,
                  116,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "fillReceipt",
          "docs": [
            "checked by the handler. It is created only after all transfers succeed."
          ],
          "writable": true
        },
        {
          "name": "cancelReceipt"
        },
        {
          "name": "instructionsSysvar",
          "address": "Sysvar1nstructions1111111111111111111111111"
        },
        {
          "name": "clock",
          "address": "SysvarC1ock11111111111111111111111111111111"
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "canonicalOffer",
          "type": "bytes"
        }
      ]
    },
    {
      "name": "initMakerState",
      "discriminator": [
        117,
        129,
        8,
        114,
        181,
        151,
        22,
        37
      ],
      "accounts": [
        {
          "name": "makerState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  107,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "maker"
              }
            ]
          }
        },
        {
          "name": "maker",
          "writable": true,
          "signer": true
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "initializeConfig",
      "discriminator": [
        208,
        127,
        21,
        1,
        194,
        190,
        196,
        70
      ],
      "accounts": [
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "admin",
          "writable": true,
          "signer": true
        },
        {
          "name": "program",
          "address": "7b65PDRrqdsUuuAfcyBytzRUEVWae8kegi5Fyp1qJx6j"
        },
        {
          "name": "programData"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "clusterGenesisHash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "usdcMint",
          "type": "pubkey"
        },
        {
          "name": "maxGiveNfts",
          "type": "u16"
        }
      ]
    },
    {
      "name": "setPause",
      "discriminator": [
        63,
        32,
        154,
        2,
        56,
        103,
        79,
        45
      ],
      "accounts": [
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "config"
          ]
        }
      ],
      "args": [
        {
          "name": "paused",
          "type": "bool"
        }
      ]
    },
    {
      "name": "upsertAllowlist",
      "discriminator": [
        20,
        119,
        196,
        178,
        84,
        216,
        79,
        213
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "admin",
          "writable": true,
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "allowlistEntry",
          "docs": [
            "create or update so this can implement true upsert without init_if_needed."
          ],
          "writable": true
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "kind",
          "type": "u8"
        },
        {
          "name": "key",
          "type": "pubkey"
        },
        {
          "name": "capabilities",
          "type": "u16"
        },
        {
          "name": "active",
          "type": "bool"
        }
      ]
    }
  ],
  "accounts": [
    {
      "name": "makerState",
      "discriminator": [
        153,
        108,
        123,
        198,
        57,
        171,
        75,
        12
      ]
    },
    {
      "name": "protocolConfig",
      "discriminator": [
        207,
        91,
        250,
        28,
        152,
        179,
        215,
        209
      ]
    }
  ],
  "events": [
    {
      "name": "allowlistEntryUpdated",
      "discriminator": [
        1,
        163,
        206,
        242,
        2,
        110,
        212,
        11
      ]
    },
    {
      "name": "makerMinNonceAdvanced",
      "discriminator": [
        90,
        249,
        70,
        48,
        96,
        228,
        148,
        87
      ]
    },
    {
      "name": "makerStateInitialized",
      "discriminator": [
        174,
        194,
        205,
        91,
        16,
        23,
        46,
        132
      ]
    },
    {
      "name": "offerCancelledV1",
      "discriminator": [
        148,
        210,
        209,
        158,
        129,
        50,
        15,
        166
      ]
    },
    {
      "name": "offerSettledV1",
      "discriminator": [
        83,
        249,
        104,
        61,
        71,
        187,
        169,
        90
      ]
    },
    {
      "name": "protocolInitialized",
      "discriminator": [
        173,
        122,
        168,
        254,
        9,
        118,
        76,
        132
      ]
    },
    {
      "name": "protocolPauseChanged",
      "discriminator": [
        67,
        33,
        235,
        73,
        71,
        124,
        172,
        110
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "protocolPaused",
      "msg": "The protocol is paused"
    },
    {
      "code": 6001,
      "name": "nonZeroFee",
      "msg": "V1 protocol fees must remain zero"
    },
    {
      "code": 6002,
      "name": "invalidMaxGiveNfts",
      "msg": "The configured maximum give-NFT count is invalid"
    },
    {
      "code": 6003,
      "name": "invalidAllowlistKind",
      "msg": "The allowlist kind is unsupported"
    },
    {
      "code": 6004,
      "name": "invalidCapabilities",
      "msg": "The allowlist capability mask contains unsupported bits"
    },
    {
      "code": 6005,
      "name": "invalidAllowlistKey",
      "msg": "The allowlist key cannot be the default public key"
    },
    {
      "code": 6006,
      "name": "invalidPda",
      "msg": "The supplied PDA does not match the protocol derivation"
    },
    {
      "code": 6007,
      "name": "invalidPdaAccount",
      "msg": "The PDA account has an unexpected owner or contents"
    },
    {
      "code": 6008,
      "name": "accountAlreadyInitialized",
      "msg": "The PDA account is already initialized with different data"
    },
    {
      "code": 6009,
      "name": "minNonceNotIncreasing",
      "msg": "The maker nonce floor must increase strictly"
    },
    {
      "code": 6010,
      "name": "malformedCanonicalOffer",
      "msg": "The canonical offer is malformed"
    },
    {
      "code": 6011,
      "name": "invalidCanonicalDomain",
      "msg": "The canonical offer domain tag is invalid"
    },
    {
      "code": 6012,
      "name": "unsupportedCanonicalVersion",
      "msg": "The canonical offer schema version is unsupported"
    },
    {
      "code": 6013,
      "name": "invalidPresenceFlag",
      "msg": "A canonical presence byte is not 0 or 1"
    },
    {
      "code": 6014,
      "name": "nonCanonicalGiveOrder",
      "msg": "Canonical give NFTs are not in strict mint-byte order"
    },
    {
      "code": 6015,
      "name": "duplicateMint",
      "msg": "The canonical offer contains a duplicate mint"
    },
    {
      "code": 6016,
      "name": "emptyGive",
      "msg": "The canonical offer has no positive give leg"
    },
    {
      "code": 6017,
      "name": "zeroUsdcAmount",
      "msg": "The canonical offer contains a zero USDC amount"
    },
    {
      "code": 6018,
      "name": "wrongCluster",
      "msg": "The canonical offer cluster does not match protocol config"
    },
    {
      "code": 6019,
      "name": "wrongProgram",
      "msg": "The canonical offer program id does not match this program"
    },
    {
      "code": 6020,
      "name": "wrongMaker",
      "msg": "The canonical offer maker does not match the maker account"
    },
    {
      "code": 6021,
      "name": "invalidEd25519Instruction",
      "msg": "The immediately preceding instruction is not the exact Ed25519 verification"
    },
    {
      "code": 6022,
      "name": "signatureMismatch",
      "msg": "The canonical offer signature does not match the Ed25519 instruction"
    },
    {
      "code": 6023,
      "name": "offerExpired",
      "msg": "The offer is expired"
    },
    {
      "code": 6024,
      "name": "nonceInvalidated",
      "msg": "The offer nonce is below the maker's nonce floor"
    },
    {
      "code": 6025,
      "name": "offerCancelled",
      "msg": "The offer was cancelled"
    },
    {
      "code": 6026,
      "name": "offerAlreadyFilled",
      "msg": "The offer was already filled"
    },
    {
      "code": 6027,
      "name": "unauthorizedTaker",
      "msg": "The caller does not match the offer's specific taker"
    },
    {
      "code": 6028,
      "name": "tooManyGiveNfts",
      "msg": "The give NFT count exceeds protocol config"
    },
    {
      "code": 6029,
      "name": "invalidRemainingAccounts",
      "msg": "The fill remaining-account layout is invalid"
    },
    {
      "code": 6030,
      "name": "accountNotWritable",
      "msg": "An economic account is not writable"
    },
    {
      "code": 6031,
      "name": "duplicateEconomicAccount",
      "msg": "An economic source or destination account is reused"
    },
    {
      "code": 6032,
      "name": "unsupportedTokenProgram",
      "msg": "V1 settlement supports only the classic SPL Token program"
    },
    {
      "code": 6033,
      "name": "wrongTokenAccountProgram",
      "msg": "A token or mint account is owned by the wrong program"
    },
    {
      "code": 6034,
      "name": "invalidMintAccount",
      "msg": "A mint account is invalid"
    },
    {
      "code": 6035,
      "name": "invalidNftMint",
      "msg": "An NFT mint must have supply 1 and decimals 0"
    },
    {
      "code": 6036,
      "name": "invalidTokenAccount",
      "msg": "A token account is invalid or uninitialized"
    },
    {
      "code": 6037,
      "name": "wrongTokenMint",
      "msg": "A token account has the wrong mint"
    },
    {
      "code": 6038,
      "name": "wrongTokenOwner",
      "msg": "A source or destination token account has the wrong owner"
    },
    {
      "code": 6039,
      "name": "wrongNftAmount",
      "msg": "An NFT source account must contain exactly one token"
    },
    {
      "code": 6040,
      "name": "nftDestinationNotEmpty",
      "msg": "An NFT destination account must be empty before settlement"
    },
    {
      "code": 6041,
      "name": "missingDelegate",
      "msg": "The settlement authority delegate is missing or incorrect"
    },
    {
      "code": 6042,
      "name": "insufficientDelegatedAmount",
      "msg": "The delegated token amount is insufficient"
    },
    {
      "code": 6043,
      "name": "wrongUsdcMint",
      "msg": "The USDC mint does not match protocol config"
    },
    {
      "code": 6044,
      "name": "insufficientUsdcBalance",
      "msg": "The USDC source balance is insufficient"
    },
    {
      "code": 6045,
      "name": "invalidMetadata",
      "msg": "The Metaplex metadata account is invalid"
    },
    {
      "code": 6046,
      "name": "wrongMetadataPda",
      "msg": "The Metaplex metadata PDA does not match the NFT mint"
    },
    {
      "code": 6047,
      "name": "unsupportedNftStandard",
      "msg": "This NFT standard is explicitly unsupported in V1"
    },
    {
      "code": 6048,
      "name": "assetNotAllowlisted",
      "msg": "No active on-chain settlement allowlist entry authorizes this NFT"
    },
    {
      "code": 6049,
      "name": "wrongAllowlistEntry",
      "msg": "The selected allowlist account does not match the mint or verified collection"
    },
    {
      "code": 6050,
      "name": "arithmeticOverflow",
      "msg": "An arithmetic or size calculation overflowed"
    },
    {
      "code": 6051,
      "name": "accountSerializationFailed",
      "msg": "An account could not be serialized safely"
    }
  ],
  "types": [
    {
      "name": "allowlistEntryUpdated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "kind",
            "type": "u8"
          },
          {
            "name": "key",
            "type": "pubkey"
          },
          {
            "name": "capabilities",
            "type": "u16"
          },
          {
            "name": "active",
            "type": "bool"
          },
          {
            "name": "admin",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "makerMinNonceAdvanced",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "maker",
            "type": "pubkey"
          },
          {
            "name": "previousMinNonce",
            "type": "u64"
          },
          {
            "name": "newMinNonce",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "makerState",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "maker",
            "type": "pubkey"
          },
          {
            "name": "minNonce",
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "makerStateInitialized",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "maker",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "offerCancelledV1",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "offerHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "maker",
            "type": "pubkey"
          },
          {
            "name": "cancelledAt",
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "offerSettledV1",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "offerHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "maker",
            "type": "pubkey"
          },
          {
            "name": "taker",
            "type": "pubkey"
          },
          {
            "name": "getMint",
            "type": "pubkey"
          },
          {
            "name": "giveMints",
            "type": {
              "vec": "pubkey"
            }
          },
          {
            "name": "usdcMint",
            "type": "pubkey"
          },
          {
            "name": "usdcAmount",
            "type": "u64"
          },
          {
            "name": "feeBps",
            "type": "u16"
          },
          {
            "name": "filledAt",
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "protocolConfig",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "paused",
            "type": "bool"
          },
          {
            "name": "feeBps",
            "type": "u16"
          },
          {
            "name": "usdcMint",
            "type": "pubkey"
          },
          {
            "name": "clusterGenesisHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "allowedTokenPrograms",
            "type": {
              "array": [
                "pubkey",
                2
              ]
            }
          },
          {
            "name": "allowedTokenProgramCount",
            "type": "u8"
          },
          {
            "name": "maxGiveNfts",
            "type": "u16"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "protocolInitialized",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "clusterGenesisHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "usdcMint",
            "type": "pubkey"
          },
          {
            "name": "maxGiveNfts",
            "type": "u16"
          },
          {
            "name": "feeBps",
            "type": "u16"
          }
        ]
      }
    },
    {
      "name": "protocolPauseChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "paused",
            "type": "bool"
          }
        ]
      }
    }
  ]
};
