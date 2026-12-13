//! # blink-state-guard (SOL-12 MVP v1)
//!
//! Program që ngjitet si instruksioni i fundit i transaksionit dhe verifikon gjendjen reale pas
//! ekzekutimit: bilancin SOL, bilancet SPL/Token-2022, pronësinë, delegate-in dhe close authority.
//! Nëse ndonjë kufi shkelet, i gjithë transaksioni anulohet. Kur kalon, merr tarifën e mbrojtjes
//! sipas konfigurimit on-chain (PDA `["config"]`, i administruar nga upgrade authority / admini).
#![cfg_attr(target_os = "solana", no_std)]

#[cfg(any(test, feature = "std-helpers"))]
extern crate std;

pub mod error;
pub mod layout;
pub mod price;
pub mod verify;

#[cfg(any(all(target_os = "solana", not(feature = "no-entrypoint")), feature = "entry-check"))]
mod entrypoint;

#[cfg(test)]
mod tests;
