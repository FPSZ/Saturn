# Commercial Licensing for Saturn

Saturn is available under a **dual-licensing model**:

1. **Open-Source License (`AGPL-3.0-only`)** for the Saturn core runtime (`apps/*`, `packages/*` excluding `packages/plugin-sdk`, and `plugins/*`) — see [`LICENSE`](LICENSE).
2. **Permissive Plugin SDK License (`Apache-2.0`)** for `@saturn-universe/plugin-sdk` (`packages/plugin-sdk/`) — see [`packages/plugin-sdk/LICENSE`](packages/plugin-sdk/LICENSE).
3. **Commercial License** for organizations that want to use, embed, modify, or operate Saturn without AGPL-3.0 source-disclosure obligations.

---

## When You Can Use Saturn Under AGPL-3.0 (Free)

You may use, modify, and distribute Saturn under the terms of **GNU AGPL-3.0** at no cost for:

- Open-source projects compatible with AGPL-3.0
- Personal use and internal evaluation
- Academic and non-commercial research

Under AGPL-3.0 (including Section 13), if you modify Saturn and distribute it or make its functionality available to users over a network (for example, as a hosted agent service or SaaS), you must release the Corresponding Source of your modified version under AGPL-3.0 and preserve all copyright, [`NOTICE`](NOTICE), and license notices.

## `@saturn-universe/plugin-sdk` Exception (`Apache-2.0`)

`packages/plugin-sdk` (`@saturn-universe/plugin-sdk`) is licensed separately under **Apache-2.0**. External developers may author, publish, and commercially license independent Saturn plugins and custom Modes that depend only on `@saturn-universe/plugin-sdk` interfaces without triggering AGPL-3.0 copyleft on their own plugin code—provided they do not copy or statically/derivatively incorporate AGPL-3.0 core runtime code.

## When You Need a Commercial License

A separate Commercial License from `mick0960` is required if you wish to:

- Distribute Saturn (in whole or part) inside proprietary, closed-source products or appliances
- Operate a modified or white-labeled Saturn runtime as a commercial SaaS / hosted platform without disclosing your source code under AGPL-3.0
- Obtain enterprise OEM redistribution rights, custom indemnity, or dedicated support terms

## Contact

To request a commercial license, please contact the maintainer before deployment:

- Maintainer: `mick0960`
- Email: `mmmick0960@gmail.com`
- GitHub: <https://github.com/mick0960/Saturn>
