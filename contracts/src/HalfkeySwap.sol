// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
}

/// @title HalfkeySwap
/// @notice BNB Chain side of an atomic swap against shielded ZEC.
///
/// The ZEC sits in the Orchard/Ironwood pool under a spend key ask = a + b.
/// The ZEC seller knows a, the BNB seller knows b. Neither can spend alone.
///   claim  publishes a, so the BNB seller can now spend the ZEC.
///   refund publishes b, so the ZEC seller can take the ZEC back.
/// Exactly one of the two can happen. The windows never overlap.
///
/// Nothing about the Zcash side is stored here: no txid, no address, no amount.
contract HalfkeySwap {
    enum State { None, Open, Ready, Claimed, Refunded }

    struct Swap {
        address funder;       // locks the BNB, buys the ZEC
        address payout;       // receives the BNB on claim, may be a fresh address without gas
        address token;        // address(0) = native BNB
        uint256 amount;
        uint256 relayerFee;   // paid out of amount to whoever submits the claim for the payout address
        address claimPoint;   // address form of a*G on secp256k1
        address refundPoint;  // address form of b*G on secp256k1
        uint64 readyBy;       // funder may cancel before this unless marked ready
        uint64 refundAfter;   // claim closes and refund opens
        uint256 salt;
    }

    uint256 private constant GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798;
    uint256 private constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    /// Secrets are below 2^252 so the same integer is a valid scalar on Pallas and secp256k1.
    uint256 private constant MAX_SECRET = 1 << 252;

    mapping(bytes32 => State) public stateOf;
    /// The revealed secret. Kept in storage because public nodes prune old events, and the other
    /// side may come back days later to take its ZEC.
    mapping(bytes32 => uint256) public secretOf;
    uint256 private _lock = 1;

    event Opened(bytes32 indexed id, Swap swap);
    event Ready(bytes32 indexed id);
    event Claimed(bytes32 indexed id, uint256 secret);
    event Refunded(bytes32 indexed id, uint256 secret);

    error BadSwap();
    error BadState();
    error BadTime();
    error BadSecret();
    error NotFunder();
    error TransferFailed();
    error Reentered();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentered();
        _lock = 2;
        _;
        _lock = 1;
    }

    function idOf(Swap calldata s) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), s));
    }

    function open(Swap calldata s) external payable nonReentrant returns (bytes32 id) {
        if (
            s.funder != msg.sender || s.payout == address(0) || s.amount == 0 || s.relayerFee >= s.amount
                || s.claimPoint == address(0) || s.refundPoint == address(0) || s.claimPoint == s.refundPoint
                || s.readyBy <= block.timestamp || s.refundAfter <= s.readyBy
        ) revert BadSwap();
        id = idOf(s);
        if (stateOf[id] != State.None) revert BadState();
        stateOf[id] = State.Open;
        if (s.token == address(0)) {
            if (msg.value != s.amount) revert BadSwap();
        } else {
            if (msg.value != 0) revert BadSwap();
            uint256 before = IERC20(s.token).balanceOf(address(this));
            _call(s.token, abi.encodeWithSignature("transferFrom(address,address,uint256)", msg.sender, address(this), s.amount));
            // Rejects fee-on-transfer tokens, which would leave the contract short.
            if (IERC20(s.token).balanceOf(address(this)) - before != s.amount) revert TransferFailed();
        }
        emit Opened(id, s);
    }

    /// The funder saw the ZEC confirmed and gives up the early cancel.
    function setReady(Swap calldata s) external {
        bytes32 id = idOf(s);
        if (msg.sender != s.funder) revert NotFunder();
        if (stateOf[id] != State.Open) revert BadState();
        stateOf[id] = State.Ready;
        emit Ready(id);
    }

    /// Anyone may submit. The money always goes to the payout address fixed at open.
    function claim(Swap calldata s, uint256 secret) external nonReentrant {
        bytes32 id = idOf(s);
        State st = stateOf[id];
        if (st != State.Open && st != State.Ready) revert BadState();
        if (block.timestamp >= s.refundAfter || (st == State.Open && block.timestamp < s.readyBy)) revert BadTime();
        if (pointOf(secret) != s.claimPoint) revert BadSecret();
        stateOf[id] = State.Claimed;
        secretOf[id] = secret;
        emit Claimed(id, secret);
        uint256 fee = msg.sender == s.payout ? 0 : s.relayerFee;
        _pay(s.token, s.payout, s.amount - fee);
        if (fee != 0) _pay(s.token, msg.sender, fee);
    }

    /// Before readyBy if not marked ready, or after refundAfter.
    function refund(Swap calldata s, uint256 secret) external nonReentrant {
        bytes32 id = idOf(s);
        State st = stateOf[id];
        if (st != State.Open && st != State.Ready) revert BadState();
        if (msg.sender != s.funder) revert NotFunder();
        bool early = st == State.Open && block.timestamp < s.readyBy;
        if (!early && block.timestamp < s.refundAfter) revert BadTime();
        if (pointOf(secret) != s.refundPoint) revert BadSecret();
        stateOf[id] = State.Refunded;
        secretOf[id] = secret;
        emit Refunded(id, secret);
        _pay(s.token, s.funder, s.amount);
    }

    /// address(secret * G) for about 3,000 gas: ecrecover computes r^-1 * (s*R - z*G),
    /// and r = Gx, R = G, z = 0, s = secret*Gx leaves secret*G.
    function pointOf(uint256 secret) public pure returns (address p) {
        if (secret == 0 || secret >= MAX_SECRET) revert BadSecret();
        p = ecrecover(bytes32(0), 27, bytes32(GX), bytes32(mulmod(secret, GX, N)));
        if (p == address(0)) revert BadSecret();
    }

    function _pay(address token, address to, uint256 amount) private {
        if (token == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            _call(token, abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        }
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || token.code.length == 0 || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
