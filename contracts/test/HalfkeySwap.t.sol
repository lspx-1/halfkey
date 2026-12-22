// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {HalfkeySwap} from "../src/HalfkeySwap.sol";

interface Vm {
    function addr(uint256) external pure returns (address);
    function deal(address, uint256) external;
    function warp(uint256) external;
    function prank(address) external;
    function expectRevert(bytes4) external;
    function assume(bool) external pure;
}

contract Token {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public tax;
    constructor(uint256 t) { tax = t; }
    function mint(address a, uint256 n) external { balanceOf[a] += n; }
    function approve(address a, uint256 n) external returns (bool) { allowance[msg.sender][a] = n; return true; }
    function transfer(address a, uint256 n) external returns (bool) { balanceOf[msg.sender] -= n; balanceOf[a] += n - tax; return true; }
    function transferFrom(address f, address a, uint256 n) external returns (bool) {
        allowance[f][msg.sender] -= n; balanceOf[f] -= n; balanceOf[a] += n - tax; return true;
    }
}

contract Reenter {
    HalfkeySwap h; HalfkeySwap.Swap s; uint256 k; bool public blocked;
    constructor(HalfkeySwap _h) { h = _h; }
    function set(HalfkeySwap.Swap calldata _s, uint256 _k) external { s = _s; k = _k; }
    receive() external payable {
        try h.claim(s, k) {} catch (bytes memory e) { blocked = bytes4(e) == HalfkeySwap.Reentered.selector; }
    }
}

contract HalfkeySwapTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    HalfkeySwap h;
    address bob = address(0xB0B);
    address fresh = address(0xF4E5);
    address relayer = address(0x4E1A);
    uint256 a = 0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef;
    uint256 b = 0x0fedcba987654321fedcba987654321fedcba987654321fedcba987654321fed;

    function setUp() public { h = new HalfkeySwap(); vm.deal(bob, 100 ether); vm.warp(1000); }

    function mk() internal view returns (HalfkeySwap.Swap memory s) {
        s = HalfkeySwap.Swap(bob, fresh, address(0), 1 ether, 0.01 ether, vm.addr(a), vm.addr(b), 2000, 3000, 7);
    }
    function go(HalfkeySwap.Swap memory s) internal { vm.prank(bob); h.open{value: s.amount}(s); }

    function testFuzz_pointMatchesSecp256k1(uint256 k) public view {
        k = k % ((1 << 252) - 1) + 1;
        require(h.pointOf(k) == vm.addr(k), "point");
    }
    function test_rejectsZeroAndLargeSecrets() public {
        vm.expectRevert(HalfkeySwap.BadSecret.selector); h.pointOf(0);
        vm.expectRevert(HalfkeySwap.BadSecret.selector); h.pointOf(1 << 252);
    }
    function test_relayedClaimPaysFreshAddress() public {
        HalfkeySwap.Swap memory s = mk(); go(s);
        vm.prank(bob); h.setReady(s);
        vm.prank(relayer); h.claim(s, a);
        require(fresh.balance == 0.99 ether && relayer.balance == 0.01 ether && address(h).balance == 0, "paid");
        vm.warp(3000); vm.prank(bob); vm.expectRevert(HalfkeySwap.BadState.selector); h.refund(s, b);
    }
    function test_payoutClaimsWithoutFee() public {
        HalfkeySwap.Swap memory s = mk(); go(s);
        vm.warp(2000); vm.prank(fresh); h.claim(s, a);
        require(fresh.balance == 1 ether, "full");
    }
    /// At every second exactly one side can act, never both.
    function testFuzz_windowsNeverOverlap(uint64 t, bool ready) public {
        t = uint64(1000 + uint256(t) % 4000);
        HalfkeySwap.Swap memory s = mk(); go(s);
        if (ready) { vm.prank(bob); h.setReady(s); }
        vm.warp(t);
        bool claimOpen = t < 3000 && (ready || t >= 2000);
        if (claimOpen) {
            vm.prank(bob); vm.expectRevert(HalfkeySwap.BadTime.selector); h.refund(s, b);
            vm.prank(relayer); h.claim(s, a);
        } else {
            vm.expectRevert(HalfkeySwap.BadTime.selector); h.claim(s, a);
            vm.prank(bob); h.refund(s, b);
        }
        require(address(h).balance == 0, "empty");
        require(h.secretOf(h.idOf(s)) == (claimOpen ? a : b), "secret kept");
    }
    function testFuzz_wrongSecret(uint256 k) public {
        k = k % ((1 << 252) - 1) + 1; vm.assume(k != a);
        HalfkeySwap.Swap memory s = mk(); go(s); vm.warp(2000);
        vm.expectRevert(HalfkeySwap.BadSecret.selector); h.claim(s, k);
    }
    function test_refundOnlyByFunder() public {
        HalfkeySwap.Swap memory s = mk(); go(s);
        vm.prank(relayer); vm.expectRevert(HalfkeySwap.NotFunder.selector); h.refund(s, b);
        vm.prank(relayer); vm.expectRevert(HalfkeySwap.NotFunder.selector); h.setReady(s);
    }
    function test_changedTermsAreAnotherSwap() public {
        HalfkeySwap.Swap memory s = mk(); go(s); vm.warp(2000);
        s.payout = relayer;
        vm.prank(relayer); vm.expectRevert(HalfkeySwap.BadState.selector); h.claim(s, a);
    }
    function test_noDoubleOpen() public {
        HalfkeySwap.Swap memory s = mk(); go(s);
        vm.prank(bob); vm.expectRevert(HalfkeySwap.BadState.selector); h.open{value: 1 ether}(s);
    }
    function test_token() public {
        Token t = new Token(0); t.mint(bob, 5 ether);
        HalfkeySwap.Swap memory s = mk(); s.token = address(t);
        vm.prank(bob); t.approve(address(h), 5 ether);
        vm.prank(bob); h.open(s);
        vm.warp(2000); vm.prank(relayer); h.claim(s, a);
        require(t.balanceOf(fresh) == 0.99 ether && t.balanceOf(relayer) == 0.01 ether, "token");
    }
    function test_rejectsTaxedToken() public {
        Token t = new Token(1); t.mint(bob, 5 ether);
        HalfkeySwap.Swap memory s = mk(); s.token = address(t);
        vm.prank(bob); t.approve(address(h), 5 ether);
        vm.prank(bob); vm.expectRevert(HalfkeySwap.TransferFailed.selector); h.open(s);
    }
    function test_reentrancyBlocked() public {
        Reenter r = new Reenter(h);
        HalfkeySwap.Swap memory s = mk(); s.payout = address(r); go(s);
        HalfkeySwap.Swap memory s2 = mk(); s2.payout = address(r); s2.salt = 8; go(s2);
        r.set(s2, a); vm.warp(2000); vm.prank(relayer); h.claim(s, a);
        require(r.blocked() && address(h).balance == 1 ether, "reentered");
    }
}
